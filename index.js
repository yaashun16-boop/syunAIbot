
const {
    Client,
    GatewayIntentBits,
    REST,
    Routes,
    SlashCommandBuilder,
    EmbedBuilder,
    ActivityType
} = require('discord.js');

const express = require('express');
const crypto = require('crypto');
const messages = require('./messages');

const app = express();
const port = process.env.PORT || 3000;

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// ======================================
// 環境変数
// ======================================

const ADMIN_PIN = process.env.ADMIN_PIN;
const SESSION_SECRET = process.env.SESSION_SECRET;
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;

if (!ADMIN_PIN) {
    console.error('ADMIN_PIN が設定されていません。');
}

if (!SESSION_SECRET) {
    throw new Error('SESSION_SECRET が設定されていません。');
}

// ======================================
// Bot管理用変数
// ======================================

let botState = 'stopped';
let botLastError = '';
let loginPromise = null;
let stopRequested = false;
let botStartedAt = null;

let currentActivityText = 'みんなとおしゃべり中☆';
let currentOnlineStatus = 'online';
let currentActivityType = ActivityType.Playing;

const channelSettings = new Map();

const stats = {
    totalSentMessages: 0,
    totalReceivedMessages: 0,
    totalCommandsExecuted: 0,
    totalAuthCount: 0,
    startTime: Date.now()
};

// ======================================
// ログ管理
// ======================================

const consoleLogs = [];
const originalLog = console.log;
const originalError = console.error;

function captureLog(type, args) {
    const time = new Date().toLocaleTimeString('ja-JP');

    const logText = args.map(arg => {
        if (typeof arg === 'object') {
            try {
                return JSON.stringify(arg);
            } catch {
                return String(arg);
            }
        }
        return String(arg);
    }).join(' ');

    consoleLogs.unshift(`[${time}] [${type}] ${logText}`);

    if (consoleLogs.length > 100) {
        consoleLogs.pop();
    }
}

console.log = (...args) => {
    originalLog(...args);
    captureLog('INFO', args);
};

console.error = (...args) => {
    originalError(...args);
    captureLog('ERROR', args);
};

// ======================================
// 起動時間
// ======================================

function getBotUptimeSeconds() {
    if (!botStartedAt || !client.isReady()) {
        return 0;
    }

    return Math.floor((Date.now() - botStartedAt) / 1000);
}

function formatUptime(totalSeconds) {
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    return `${days}日 ${hours}時間 ${minutes}分 ${seconds}秒`;
}

// ======================================
// PIN認証・Cookieセッション
// ======================================

const SESSION_MAX_AGE = 12 * 60 * 60 * 1000;

function safeCompare(a, b) {
    const first = Buffer.from(String(a));
    const second = Buffer.from(String(b));

    if (first.length !== second.length) {
        return false;
    }

    return crypto.timingSafeEqual(first, second);
}

function createSessionToken() {
    const expires = Date.now() + SESSION_MAX_AGE;

    const signature = crypto
        .createHmac('sha256', SESSION_SECRET)
        .update(String(expires))
        .digest('hex');

    return `${expires}.${signature}`;
}

function getCookie(req, name) {
    const cookies = (req.headers.cookie || '').split(';');

    for (const cookie of cookies) {
        const index = cookie.indexOf('=');

        if (index === -1) continue;

        const key = cookie.slice(0, index).trim();
        const value = cookie.slice(index + 1).trim();

        if (key === name) {
            try {
                return decodeURIComponent(value);
            } catch {
                return null;
            }
        }
    }

    return null;
}

function verifySession(req) {
    const token = getCookie(req, 'admin_session');

    if (!token) return false;

    const parts = token.split('.');

    if (parts.length !== 2) return false;

    const [expires, signature] = parts;

    if (!/^\d+$/.test(expires)) return false;

    if (Number(expires) < Date.now()) return false;

    const expected = crypto
        .createHmac('sha256', SESSION_SECRET)
        .update(expires)
        .digest('hex');

    return safeCompare(signature, expected);
}

function requireAdmin(req, res, next) {
    if (!verifySession(req)) {
        return res.status(401).json({
            error: 'ログインしてください'
        });
    }

    next();
}

function setSessionCookie(res) {
    const secure = process.env.NODE_ENV === 'production';

    res.cookie = undefined;

    res.setHeader(
        'Set-Cookie',
        `admin_session=${encodeURIComponent(createSessionToken())}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${SESSION_MAX_AGE / 1000}${secure ? '; Secure' : ''}`
    );
}

function clearSessionCookie(res) {
    const secure = process.env.NODE_ENV === 'production';

    res.setHeader(
        'Set-Cookie',
        `admin_session=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`
    );
}

// ======================================
// Discord Bot
// ======================================

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
    ],
    ws: {
        properties: {
            browser: 'Discord Android'
        }
    }
});

// ======================================
// スラッシュコマンド
// ======================================

const commands = [
    new SlashCommandBuilder()
        .setName('ここで話さない')
        .setDescription('このチャンネルを自動返信対象から外すんね'),

    new SlashCommandBuilder()
        .setName('ここで話す')
        .setDescription('指定したチャンネルで自動返信するぜ☆')
        .addBooleanOption(option =>
            option.setName('メンションなし')
                .setDescription('メンションなしでも返信するか')
                .setRequired(false)
        )
        .addChannelOption(option =>
            option.setName('チャンネル')
                .setDescription('対象チャンネル')
                .setRequired(false)
        )
        .addIntegerOption(option =>
            option.setName('確率')
                .setDescription('返信確率（1〜100%）')
                .setMinValue(1)
                .setMaxValue(100)
                .setRequired(false)
        ),

    new SlashCommandBuilder()
        .setName('確率変えよー')
        .setDescription('このチャンネルの反応確率を変更')
        .addIntegerOption(option =>
            option.setName('確率')
                .setDescription('新しい確率')
                .setMinValue(1)
                .setMaxValue(100)
                .setRequired(true)
        ),

    new SlashCommandBuilder()
        .setName('今どんなかんじ')
        .setDescription('Botの状態を確認する'),

    new SlashCommandBuilder()
        .setName('ステータス')
        .setDescription('Botのプロフィールを変更')
        .addStringOption(option =>
            option.setName('内容')
                .setDescription('表示する文字')
                .setRequired(true)
        )
        .addStringOption(option =>
            option.setName('種類')
                .setDescription('ステータスの種類')
                .setRequired(false)
                .addChoices(
                    { name: 'プレイ中', value: 'Playing' },
                    { name: '視聴中', value: 'Watching' },
                    { name: '再生中', value: 'Listening' },
                    { name: '参戦中', value: 'Competing' }
                )
        )
        .addStringOption(option =>
            option.setName('オンライン状態')
                .setDescription('オンライン状態')
                .setRequired(false)
                .addChoices(
                    { name: 'オンライン', value: 'online' },
                    { name: '退席中', value: 'idle' },
                    { name: '取り込み中', value: 'dnd' },
                    { name: 'オフライン表示', value: 'invisible' }
                )
        )
].map(command => command.toJSON());

// ======================================
// Bot起動
// ======================================

async function startBot() {
    if (!DISCORD_TOKEN) {
        throw new Error('DISCORD_TOKEN が設定されていません。');
    }

    if (client.isReady()) {
        botState = 'running';
        return;
    }

    if (loginPromise) {
        await loginPromise;
        return;
    }

    stopRequested = false;
    botState = 'starting';
    botLastError = '';

    const currentLogin = client.login(DISCORD_TOKEN);
    loginPromise = currentLogin;

    try {
        await currentLogin;

        if (stopRequested) {
            client.destroy();
            botStartedAt = null;
            botState = 'stopped';
            return;
        }

        botState = client.isReady() ? 'running' : 'starting';

        console.log('Discord Botのログイン処理が完了しました。');

    } catch (error) {
        botState = 'stopped';
        botStartedAt = null;
        botLastError = error.message || String(error);
        throw error;

    } finally {
        if (loginPromise === currentLogin) {
            loginPromise = null;
        }
    }
}

// ======================================
// Bot停止
// ======================================

async function stopBot() {
    stopRequested = true;
    botState = 'stopping';

    try {
        client.destroy();

        const pendingLogin = loginPromise;

        if (pendingLogin) {
            await Promise.race([
                pendingLogin.catch(() => {}),
                new Promise(resolve => setTimeout(resolve, 5000))
            ]);
        }

        client.destroy();

        loginPromise = null;
        botStartedAt = null;
        botState = 'stopped';
        botLastError = '';

        console.log('Botを停止しました。Web管理パネルは稼働中です。');

    } catch (error) {
        botState = 'stopped';
        botStartedAt = null;
        botLastError = error.message || String(error);

        console.error('Bot停止エラー:', botLastError);

        throw error;
    }
}

// ======================================
// Discord Ready
// ======================================

client.on('ready', async () => {
    if (stopRequested) {
        client.destroy();
        botStartedAt = null;
        botState = 'stopped';
        return;
    }

    botState = 'running';
    botStartedAt = Date.now();
    botLastError = '';

    console.log(`${client.user.tag} がログインしました！`);

    client.user.setPresence({
        activities: [{
            name: currentActivityText,
            type: currentActivityType
        }],
        status: currentOnlineStatus
    });

    const rest = new REST({ version: '10' })
        .setToken(DISCORD_TOKEN);

    try {
        await rest.put(
            Routes.applicationCommands(client.user.id),
            { body: commands }
        );

        console.log('スラッシュコマンド登録完了！');

    } catch (error) {
        console.error('コマンド登録エラー:', error);
    }
});

// ======================================
// サーバー参加
// ======================================

client.on('guildCreate', guild => {
    stats.totalAuthCount++;

    console.log(`新しいサーバーに導入されました: ${guild.name}`);
});

// ======================================
// スラッシュコマンド処理
// ======================================

client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand()) return;
    if (!client.isReady() || stopRequested) return;

    stats.totalCommandsExecuted++;

    const { commandName, channelId } = interaction;

    try {
        if (commandName === 'ここで話さない') {
            channelSettings.delete(channelId);

            await interaction.reply(
                '了解！このチャンネルではもう勝手に話さないようにするんね〜'
            );
        }

        else if (commandName === 'ここで話す') {
            const targetChannel =
                interaction.options.getChannel('チャンネル') ||
                interaction.channel;

            const noMention =
                interaction.options.getBoolean('メンションなし') ?? true;

            const probability =
                interaction.options.getInteger('確率') ?? 100;

            channelSettings.set(targetChannel.id, {
                enabled: noMention,
                probability
            });

            await interaction.reply(
                `よっしゃ！ <#${targetChannel.id}> で自動返信を設定したぜ☆（メンションなし反応: **${noMention ? 'ON' : 'OFF'}** / 反応確率: **${probability}%**）`
            );
        }

        else if (commandName === '確率変えよー') {
            const probability =
                interaction.options.getInteger('確率');

            const current = channelSettings.get(channelId);

            if (!current || !current.enabled) {
                channelSettings.set(channelId, {
                    enabled: true,
                    probability
                });

                await interaction.reply(
                    `自動返信ON！反応確率を **${probability}%** に設定したぜ☆`
                );

            } else {
                current.probability = probability;
                channelSettings.set(channelId, current);

                await interaction.reply(
                    `反応確率を **${probability}%** に変更したぜ☆`
                );
            }
        }

        else if (commandName === '今どんなかんじ') {
            const uptime = getBotUptimeSeconds();

            const guildCount = client.guilds.cache.size;

            const userCount = client.guilds.cache.reduce(
                (total, guild) => total + guild.memberCount,
                0
            );

            const embed = new EmbedBuilder()
                .setColor(0x00FF7F)
                .setTitle('📊 しゅんAIBOTのステータスだぜ☆')
                .addFields(
                    {
                        name: '📶 応答速度',
                        value: `${client.ws.ping} ms`,
                        inline: true
                    },
                    {
                        name: '⏱️ 連続稼働時間',
                        value: formatUptime(uptime),
                        inline: true
                    },
                    {
                        name: '🏰 導入サーバー数',
                        value: `${guildCount} サーバー`,
                        inline: true
                    },
                    {
                        name: '👥 合計ユーザー数',
                        value: `${userCount} 人`,
                        inline: true
                    },
                    {
                        name: '💬 総送信数',
                        value: `${stats.totalSentMessages} 件`,
                        inline: true
                    },
                    {
                        name: '🤖 モード',
                        value: 'ランダムセリフ',
                        inline: true
                    },
                    {
                        name: '🎮 表示ステータス',
                        value: `\`${currentActivityText}\``,
                        inline: false
                    }
                );

            await interaction.reply({ embeds: [embed] });
        }

        else if (commandName === 'ステータス') {
            const text = interaction.options.getString('内容');

            const typeStr =
                interaction.options.getString('種類') || 'Playing';

            const onlineOpt =
                interaction.options.getString('オンライン状態');

            const typeMap = {
                Playing: ActivityType.Playing,
                Watching: ActivityType.Watching,
                Listening: ActivityType.Listening,
                Competing: ActivityType.Competing
            };

            currentActivityText = text;
            currentActivityType = typeMap[typeStr] || ActivityType.Playing;

            if (onlineOpt) {
                currentOnlineStatus = onlineOpt;
            }

            client.user.setPresence({
                activities: [{
                    name: text,
                    type: currentActivityType
                }],
                status: currentOnlineStatus
            });

            await interaction.reply(
                `🎮 ステータスを **「${text}」** に変更したぜ☆`
            );
        }

    } catch (error) {
        console.error('コマンド処理エラー:', error);

        if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({
                content: 'エラーが発生しました。',
                ephemeral: true
            }).catch(() => {});
        }
    }
});

// ======================================
// ランダム返信
// ======================================

client.on('messageCreate', async message => {
    if (!client.isReady()) return;
    if (stopRequested) return;
    if (message.author.bot || !message.guild) return;

    stats.totalReceivedMessages++;

    const isMentioned = message.mentions.has(client.user);

    let isReplyToBot = false;

    if (message.reference && message.reference.messageId) {
        try {
            const repliedMessage =
                await message.channel.messages.fetch(
                    message.reference.messageId
                );

            if (repliedMessage.author.id === client.user.id) {
                isReplyToBot = true;
            }
        } catch {}
    }

    const setting = channelSettings.get(message.channel.id);

    let shouldReply = false;

    if (isMentioned || isReplyToBot) {
        shouldReply = true;

    } else if (setting && setting.enabled) {
        const roll = Math.random() * 100;

        if (roll < setting.probability) {
            shouldReply = true;
        }
    }

    if (!shouldReply) return;

    if (!messages || messages.length === 0) return;

    const randomMsg =
        messages[Math.floor(Math.random() * messages.length)];

    if (
        !randomMsg ||
        typeof randomMsg !== 'string' ||
        randomMsg.trim() === ''
    ) return;

    const greetings = [
        'こんにちは！',
        'やっほー！',
        'お疲れ様！',
        'おっ、',
        'やあ！',
        'こんにちはだよ！'
    ];

    const greeting =
        greetings[Math.floor(Math.random() * greetings.length)];

    const finalReply = `${greeting} ${randomMsg}`;

    try {
        await message.channel.sendTyping();
        await message.reply(finalReply);

        stats.totalSentMessages++;

    } catch (error) {
        console.error('返信エラー:', error);
    }
});

// ======================================
// Webサーバー
// ======================================

// UptimeRobot用
app.get('/ping', (req, res) => {
    res.status(200).send('OK');
});

// ======================================
// ログイン画面
// ======================================

app.get('/', (req, res) => {
    if (verifySession(req)) {
        return res.redirect('/admin');
    }

    res.send(`
<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>しゅんAIBOT ログイン</title>
<style>
body {
    font-family: sans-serif;
    background: #1e1e1e;
    color: white;
    display: flex;
    justify-content: center;
    align-items: center;
    min-height: 100vh;
    margin: 0;
}
.box {
    background: #2c2f33;
    padding: 30px;
    border-radius: 12px;
    text-align: center;
    width: 300px;
    box-shadow: 0 4px 15px #0008;
}
input {
    padding: 12px;
    font-size: 18px;
    width: 80%;
    border-radius: 6px;
    border: none;
    text-align: center;
    margin-bottom: 15px;
}
button {
    padding: 12px;
    background: #00FF7F;
    color: black;
    font-weight: bold;
    border: none;
    border-radius: 6px;
    cursor: pointer;
    width: 90%;
}
</style>
</head>
<body>
<div class="box">
<h2>🔒 しゅんAIBOT<br>管理パネル</h2>
<p>管理用PINを入力してね</p>
<form action="/login" method="POST">
<input type="password" name="pin" maxlength="100"
placeholder="PINコード" required autofocus>
<br>
<button type="submit">ログイン</button>
</form>
</div>
</body>
</html>
    `);
});

// ======================================
// ログイン処理
// ======================================

app.post('/login', (req, res) => {
    const pin = String(req.body.pin || '');

    if (!ADMIN_PIN || !safeCompare(pin, ADMIN_PIN)) {
        return res.status(401).send(`
            <h2 style="color:red;text-align:center;">
                PINコードが違います！
            </h2>
            <p style="text-align:center;">
                <a href="/">ログイン画面に戻る</a>
            </p>
        `);
    }

    setSessionCookie(res);

    res.redirect('/admin');
});

// ======================================
// ログアウト
// ======================================

app.post('/logout', (req, res) => {
    clearSessionCookie(res);
    res.redirect('/');
});

// ======================================
// ステータスAPI
// ======================================

app.get('/api/stats', requireAdmin, (req, res) => {
    const memoryUsage = process.memoryUsage();

    const uptimeSeconds = getBotUptimeSeconds();

    const statusNameMap = {
        online: '🟢 オンライン',
        idle: '🌙 退席中',
        dnd: '⛔ 取り込み中',
        invisible: '⚫ オフライン表示'
    };

    const guildCount = client.isReady()
        ? client.guilds.cache.size
        : 0;

    const userCount = client.isReady()
        ? client.guilds.cache.reduce(
            (total, guild) => total + guild.memberCount,
            0
        )
        : 0;

    res.json({
        botState,
        discordConnected: client.isReady(),
        botLastError,

        onlineStatusLabel:
            statusNameMap[currentOnlineStatus] || 'オンライン',

        activityText: currentActivityText,

        ping: client.isReady() ? client.ws.ping : 0,

        uptimeSeconds,
        uptimeText: formatUptime(uptimeSeconds),

        totalSentMessages: stats.totalSentMessages,
        totalReceivedMessages: stats.totalReceivedMessages,
        totalCommandsExecuted: stats.totalCommandsExecuted,
        totalAuthCount: stats.totalAuthCount,

        commandCount: commands.length,
        guildCount,
        userCount,

        rssMB: (memoryUsage.rss / 1024 / 1024).toFixed(2),

        activeChannelsCount: channelSettings.size,

        logs: consoleLogs.slice(0, 30).join('\n')
    });
});

// ======================================
// 管理パネル操作
// ======================================

app.post('/admin', requireAdmin, async (req, res) => {
    const action = req.body.action;

    try {
        if (action === 'bot-start') {
            await startBot();
        }

        if (action === 'bot-stop') {
            await stopBot();
        }

        if (
            req.body.newActivity &&
            req.body.newActivity.trim().length > 0
        ) {
            currentActivityText = req.body.newActivity.trim();
        }

        if (
            req.body.newOnlineStatus &&
            ['online', 'idle', 'dnd', 'invisible']
                .includes(req.body.newOnlineStatus)
        ) {
            currentOnlineStatus = req.body.newOnlineStatus;
        }

        if (client.isReady() && client.user) {
            client.user.setPresence({
                activities: [{
                    name: currentActivityText,
                    type: currentActivityType
                }],
                status: currentOnlineStatus
            });
        }

    } catch (error) {
        botLastError = error.message || String(error);
        console.error('管理パネル操作エラー:', botLastError);
    }

    res.redirect('/admin');
});

// ======================================
// 管理パネル画面
// ======================================

app.get('/admin', requireAdmin, (req, res) => {
    res.send(`
<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>しゅんAIBOT 管理パネル</title>

<style>
body {
    font-family: sans-serif;
    background: #1e1e1e;
    color: white;
    padding: 20px;
    max-width: 750px;
    margin: 0 auto;
}
.card {
    background: #2c2f33;
    padding: 20px;
    border-radius: 10px;
    margin-bottom: 20px;
}
h1 {
    color: #00FF7F;
    font-size: 22px;
}
h3 {
    color: #00FF7F;
    border-bottom: 1px solid #444;
    padding-bottom: 8px;
}
.live-badge {
    font-size: 12px;
    background: #00FF7F;
    color: black;
    padding: 5px 9px;
    border-radius: 12px;
}
.grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    gap: 10px;
}
.stat {
    font-size: 14px;
    background: #23272a;
    padding: 12px;
    border-radius: 6px;
}
.stat strong {
    color: #aaa;
    display: block;
    font-size: 12px;
    margin-bottom: 5px;
}
.stat span {
    font-size: 15px;
    font-weight: bold;
}
.btn-group {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 10px;
}
button {
    padding: 11px;
    border: none;
    border-radius: 6px;
    font-weight: bold;
    cursor: pointer;
    flex: 1;
}
input[type="text"] {
    padding: 10px;
    border-radius: 6px;
    border: none;
    flex: 1;
    min-width: 100px;
}
.btn-normal {
    background: #00FF7F;
    color: black;
}
.btn-maint {
    background: #FFD700;
    color: black;
}
.btn-stop {
    background: #FF4500;
    color: white;
}
.btn-blue {
    background: #5865F2;
    color: white;
}
.console-box {
    background: black;
    color: #00FF7F;
    font-family: monospace;
    padding: 12px;
    border-radius: 6px;
    height: 180px;
    overflow-y: auto;
    font-size: 12px;
    white-space: pre-wrap;
}
.logout {
    background: #555;
    color: white;
    width: 100%;
}
</style>
</head>

<body>

<h1>
🤖 しゅんAIBOT 管理パネル
<span class="live-badge">⚡ 1秒自動更新</span>
</h1>

<div class="card">
<h3>🤖 Bot起動・停止管理</h3>

<div class="grid">
    <div class="stat">
        <strong>Botプロセス状態</strong>
        <span id="botState">確認中...</span>
    </div>

    <div class="stat">
        <strong>Discord接続状態</strong>
        <span id="discordConnected">確認中...</span>
    </div>
</div>

<div class="btn-group">
    <form action="/admin" method="POST" style="flex:1;">
        <input type="hidden" name="action" value="bot-start">
        <button class="btn-normal" type="submit">▶ Bot起動</button>
    </form>

    <form action="/admin" method="POST" style="flex:1;">
        <input type="hidden" name="action" value="bot-stop">
        <button class="btn-stop" type="submit">■ Bot停止</button>
    </form>
</div>

<p id="botLastError" style="color:#ff7777;"></p>

<small style="color:#aaa;">
Botを停止してもWeb管理パネルは動き続けます。
</small>
</div>

<div class="card">
<h3>📊 基本ステータス</h3>

<div class="grid">

    <div class="stat">
        <strong>オンライン状態</strong>
        <span id="onlineStatusLabel">読込中...</span>
    </div>

    <div class="stat">
        <strong>表示ステータス</strong>
        <span id="activityText">読込中...</span>
    </div>

    <div class="stat">
        <strong>応答速度</strong>
        <span><span id="ping">0</span> ms</span>
    </div>

    <div class="stat">
        <strong>連続稼働時間</strong>
        <span id="uptimeText">0日 0時間 0分 0秒</span>
    </div>

    <div class="stat">
        <strong>導入サーバー数</strong>
        <span id="guildCount">0</span>
    </div>

    <div class="stat">
        <strong>総ユーザー数</strong>
        <span id="userCount">0</span>
    </div>

    <div class="stat">
        <strong>総送信メッセージ数</strong>
        <span id="totalSentMessages">0</span>
    </div>

    <div class="stat">
        <strong>受信メッセージ数</strong>
        <span id="totalReceivedMessages">0</span>
    </div>

    <div class="stat">
        <strong>実行コマンド数</strong>
        <span id="totalCommandsExecuted">0</span>
    </div>

    <div class="stat">
        <strong>メモリ使用量</strong>
        <span id="rssMB">0</span> MB
    </div>

</div>
</div>

<div class="card">
<h3>💻 リアルタイムコンソールログ</h3>
<div id="logs" class="console-box">
ログを読み込んでいます...
</div>
</div>

<div class="card">
<h3>🎮 ステータス・オンライン状態変更</h3>

<form action="/admin" method="POST"
style="display:flex;gap:8px;margin-bottom:12px;">
    <input type="text"
        name="newActivity"
        placeholder="新しいステータス文字を入力"
        required>
    <button type="submit" class="btn-blue">
        文字変更
    </button>
</form>

<div class="btn-group">

<form action="/admin" method="POST" style="flex:1;">
    <input type="hidden" name="newOnlineStatus" value="online">
    <button class="btn-normal">🟢 オンライン</button>
</form>

<form action="/admin" method="POST" style="flex:1;">
    <input type="hidden" name="newOnlineStatus" value="idle">
    <button class="btn-maint">🌙 退席中</button>
</form>

<form action="/admin" method="POST" style="flex:1;">
    <input type="hidden" name="newOnlineStatus" value="dnd">
    <button class="btn-stop">⛔ 取り込み中</button>
</form>

<form action="/admin" method="POST" style="flex:1;">
    <input type="hidden" name="newOnlineStatus" value="invisible">
    <button style="background:#555;color:white;">
        ⚫ オフライン表示
    </button>
</form>

</div>
</div>

<div class="card">
<form action="/logout" method="POST">
    <button class="logout" type="submit">
        ログアウト
    </button>
</form>
</div>

<script>
async function updateStats() {
    try {
        const response = await fetch('/api/stats', {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store'
        });

        if (response.status === 401) {
            location.href = '/';
            return;
        }

        if (!response.ok) return;

        const data = await response.json();

        const ids = [
            'onlineStatusLabel',
            'activityText',
            'ping',
            'uptimeText',
            'guildCount',
            'userCount',
            'totalSentMessages',
            'totalReceivedMessages',
            'totalCommandsExecuted',
            'rssMB'
        ];

        for (const id of ids) {
            const element = document.getElementById(id);

            if (element && data[id] !== undefined) {
                element.textContent = data[id];
            }
        }

        const connected =
            document.getElementById('discordConnected');

        connected.textContent = data.discordConnected
            ? '🟢 接続中'
            : '⚫ 未接続';

        const state =
            document.getElementById('botState');

        const stateNames = {
            running: '🟢 起動中',
            starting: '🟡 起動処理中',
            stopping: '🟠 停止処理中',
            stopped: '⚫ 停止中'
        };

        state.textContent =
            stateNames[data.botState] || data.botState;

        const error =
            document.getElementById('botLastError');

        error.textContent = data.botLastError
            ? 'エラー: ' + data.botLastError
            : '';

        const logBox =
            document.getElementById('logs');

        logBox.textContent =
            data.logs || 'ログはありません';

    } catch (error) {
        console.error('ステータス更新エラー:', error);
    }
}

updateStats();

// 1秒ごとに更新
setInterval(updateStats, 1000);
</script>

</body>
</html>
    `);
});

// ======================================
// Webサーバー起動
// ======================================

app.listen(port, () => {
    console.log(`Webサーバー起動 (Port: ${port})`);
});

// ======================================
// Bot自動起動
// ======================================

startBot().catch(error => {
    console.error(
        '初回Bot起動エラー:',
        error.message || error
    );
});
