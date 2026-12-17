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
const PORT = process.env.PORT || 3000;
const REGISTER_COMMANDS = process.env.REGISTER_COMMANDS === 'true';
const bootStartTime = Date.now();

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// ======================================
// 環境変数
// ======================================

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const ADMIN_PIN = process.env.ADMIN_PIN;
const SESSION_SECRET = process.env.SESSION_SECRET;

// 管理画面はPIN認証のみ（Discord OAuth2は使用しません）

if (!DISCORD_TOKEN) {
    throw new Error('DISCORD_TOKEN が設定されていません。');
}

if (!ADMIN_PIN) {
    throw new Error('ADMIN_PIN が設定されていません。');
}

if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
    throw new Error('SESSION_SECRET は32文字以上で設定してください。');
}

// ======================================
// Bot管理変数
// ======================================

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildPresences,
        GatewayIntentBits.MessageContent
    ]
});

let botState = 'stopped';
let botLastError = '';
let botStartedAt = null;
let loginPromise = null;
let hasRegisteredCommandsOnce = false;
let discordApiPing = null;
let discordApiPingCheckedAt = 0;

async function refreshDiscordApiPing() {
    if (!client.isReady()) { discordApiPing = null; return; }
    const started = Date.now();
    try {
        await client.rest.get(Routes.user());
        discordApiPing = Date.now() - started;
    } catch (error) {
        discordApiPing = null;
        console.error('Discord REST API ping測定エラー:', error.message);
    }
    discordApiPingCheckedAt = Date.now();
}

let currentActivityText = 'みんなとおしゃべり中☆';
let currentActivityType = ActivityType.Playing;
let currentActivityTypeName = 'Playing';
let currentOnlineStatus = 'online';

const channelSettings = new Map();

const stats = {
    totalSentMessages: 0,
    totalReceivedMessages: 0,
    totalCommandsExecuted: 0,
    totalAuthCount: 0
};

const logs = [];

// ======================================
// ログ
// ======================================

const originalLog = console.log;
const originalError = console.error;

function addLog(type, args) {
    const time = new Date().toLocaleString('ja-JP');

    const message = args.map(value => {
        if (typeof value === 'object') {
            try {
                return JSON.stringify(value);
            } catch {
                return String(value);
            }
        }

        return String(value);
    }).join(' ');

    logs.unshift(`[${time}] [${type}] ${message}`);

    if (logs.length > 100) {
        logs.pop();
    }
}

console.log = (...args) => {
    originalLog(...args);
    addLog('INFO', args);
};

console.error = (...args) => {
    originalError(...args);
    addLog('ERROR', args);
};

function elapsedFromBoot() {
    return `${((Date.now() - bootStartTime) / 1000).toFixed(2)}秒`;
}

// ======================================
// 起動時間
// ======================================

function getUptimeSeconds() {
    if (!botStartedAt || !client.isReady()) {
        return 0;
    }

    return Math.floor((Date.now() - botStartedAt) / 1000);
}

function formatUptime(seconds) {
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remainingSeconds = seconds % 60;

    return `${days}日 ${hours}時間 ${minutes}分 ${remainingSeconds}秒`;
}

// ======================================
// PIN認証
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

    for (const item of cookies) {
        const index = item.indexOf('=');

        if (index < 0) continue;

        const key = item.slice(0, index).trim();
        const value = item.slice(index + 1).trim();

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
        return res.status(401).json({ error: 'ログインしてください' });
    }
    next();
}

function setSessionCookie(res) {
    const secure = process.env.NODE_ENV === 'production';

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
// スラッシュコマンド
// ======================================

const commands = [
    new SlashCommandBuilder()
        .setName('ここで話さない')
        .setDescription('このチャンネルでの自動返信を停止'),

    new SlashCommandBuilder()
        .setName('ここで話す')
        .setDescription('このチャンネルで自動返信を有効化')
        .addBooleanOption(option =>
            option.setName('メンションなし')
                .setDescription('メンションなしでも返信する')
                .setRequired(false)
        )
        .addChannelOption(option =>
            option.setName('チャンネル')
                .setDescription('対象チャンネル')
                .setRequired(false)
        )
        .addIntegerOption(option =>
            option.setName('確率')
                .setDescription('返信確率')
                .setMinValue(1)
                .setMaxValue(100)
                .setRequired(false)
        ),

    new SlashCommandBuilder()
        .setName('確率変えよー')
        .setDescription('返信確率を変更')
        .addIntegerOption(option =>
            option.setName('確率')
                .setDescription('返信確率')
                .setMinValue(1)
                .setMaxValue(100)
                .setRequired(true)
        ),

    new SlashCommandBuilder()
        .setName('今どんなかんじ')
        .setDescription('Botの状態を確認'),

    new SlashCommandBuilder()
        .setName('ステータス')
        .setDescription('Botの表示ステータスを変更')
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

async function registerSlashCommands(botUserId) {
    const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
    await rest.put(
        Routes.applicationCommands(botUserId),
        { body: commands }
    );
    hasRegisteredCommandsOnce = true;
    console.log(`スラッシュコマンド登録完了（起動から ${elapsedFromBoot()}）`);
}

// ======================================
// Bot起動
// ======================================

async function startBot() {
    if (client.isReady()) {
        botState = 'running';
        return;
    }

    if (loginPromise) {
        await loginPromise;
        return;
    }

    botState = 'starting';
    botLastError = '';

    console.log(`Discordログイン開始（起動から ${elapsedFromBoot()}）`);

    const promise = client.login(DISCORD_TOKEN);
    loginPromise = promise;

    try {
        await promise;


        botState = client.isReady() ? 'running' : 'starting';

    } catch (error) {
        botState = 'stopped';
        botStartedAt = null;
        botLastError = error.message || String(error);

        throw error;

    } finally {
        if (loginPromise === promise) {
            loginPromise = null;
        }
    }
}

// ======================================
// Discord Ready
// ======================================

client.on('clientReady', async () => {
    botState = 'running';
    botStartedAt = Date.now();
    botLastError = '';
    refreshDiscordApiPing();

    console.log(`${client.user.tag} がログインしました！（起動から ${elapsedFromBoot()}）`);

    client.user.setPresence({
        activities: [{
            name: currentActivityText,
            type: currentActivityType
        }],
        status: currentOnlineStatus
    });

    if (REGISTER_COMMANDS || !hasRegisteredCommandsOnce) {
        registerSlashCommands(client.user.id).catch(error => {
            console.error('コマンド登録エラー:', error);
        });
    }
});

client.on('ready', () => {
    client.emit('clientReady');
});

setInterval(() => {
    if (client.isReady() && Date.now() - discordApiPingCheckedAt >= 30000) refreshDiscordApiPing();
}, 5000).unref();

client.on('guildCreate', guild => {
    stats.totalAuthCount++;
    console.log(`サーバーに導入: ${guild.name}`);
});

client.on('guildDelete', guild => {
    console.log(`サーバーから退出: ${guild.name}`);
});

// ======================================
// スラッシュコマンド処理
// ======================================

client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand()) return;
    if (!client.isReady()) return;

    stats.totalCommandsExecuted++;

    const commandName = interaction.commandName;
    const channelId = interaction.channelId;

    try {
        if (commandName === 'ここで話さない') {
            channelSettings.delete(channelId);

            await interaction.reply(
                '了解！このチャンネルでは自動返信を停止するね。'
            );
        }

        else if (commandName === 'ここで話す') {
            const target =
                interaction.options.getChannel('チャンネル') ||
                interaction.channel;

            const enabled =
                interaction.options.getBoolean('メンションなし') ?? true;

            const probability =
                interaction.options.getInteger('確率') ?? 100;

            channelSettings.set(target.id, {
                enabled,
                probability
            });

            await interaction.reply(
                `自動返信を設定したよ！確率: ${probability}%`
            );
        }

        else if (commandName === '確率変えよー') {
            const probability =
                interaction.options.getInteger('確率');

            channelSettings.set(channelId, {
                enabled: true,
                probability
            });

            await interaction.reply(
                `返信確率を ${probability}% に変更したよ！`
            );
        }

        else if (commandName === '今どんなかんじ') {
            const embed = new EmbedBuilder()
                .setColor(0x00ff7f)
                .setTitle('🤖 AIしゅんの状態')
                .addFields(
                    {
                        name: '応答速度',
                        value: `${client.ws.ping} ms`,
                        inline: true
                    },
                    {
                        name: '起動時間',
                        value: formatUptime(getUptimeSeconds()),
                        inline: true
                    },
                    {
                        name: '導入サーバー',
                        value: `${client.guilds.cache.size} サーバー`,
                        inline: true
                    },
                    {
                        name: '総送信数',
                        value: `${stats.totalSentMessages} 件`,
                        inline: true
                    }
                );

            await interaction.reply({ embeds: [embed] });
        }

        else if (commandName === 'ステータス') {
            const text = interaction.options.getString('内容');
            const type = interaction.options.getString('種類') || 'Playing';
            const status = interaction.options.getString('オンライン状態');

            const types = {
                Playing: ActivityType.Playing,
                Watching: ActivityType.Watching,
                Listening: ActivityType.Listening,
                Competing: ActivityType.Competing
            };

            currentActivityText = text;
            currentActivityTypeName = Object.prototype.hasOwnProperty.call(types, type) ? type : 'Playing';
            currentActivityType = types[currentActivityTypeName];

            if (status) {
                currentOnlineStatus = status;
            }

            client.user.setPresence({
                activities: [{
                    name: currentActivityText,
                    type: currentActivityType
                }],
                status: currentOnlineStatus
            });

            await interaction.reply('ステータスを変更したよ！');
        }

    } catch (error) {
        console.error('コマンドエラー:', error);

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
    if (message.author.bot || !message.guild) return;

    stats.totalReceivedMessages++;

    const mentioned = message.mentions.has(client.user);
    let repliedToBot = false;

    if (message.reference?.messageId) {
        try {
            const replied = await message.channel.messages.fetch(
                message.reference.messageId
            );

            repliedToBot = replied.author.id === client.user.id;
        } catch {}
    }

    const setting = channelSettings.get(message.channel.id);

    let shouldReply = mentioned || repliedToBot;

    if (!shouldReply && setting?.enabled) {
        shouldReply = Math.random() * 100 < setting.probability;
    }

    if (!shouldReply) return;

    if (!Array.isArray(messages) || messages.length === 0) return;

    const reply = messages[
        Math.floor(Math.random() * messages.length)
    ];

    if (typeof reply !== 'string' || !reply.trim()) return;

    try {
        await message.channel.sendTyping();
        await message.reply(reply);
        stats.totalSentMessages++;
    } catch (error) {
        console.error('返信エラー:', error);
    }
});

// ======================================
// ログイン画面
// ======================================

app.get('/', (req, res) => {
    if (verifySession(req)) {
        return res.redirect('/dashboard');
    }

    res.send(`
<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AIしゅん ログイン</title>
<style>
body {
    background:#1e1e1e;
    color:white;
    font-family:sans-serif;
    display:flex;
    justify-content:center;
    align-items:center;
    min-height:100vh;
    margin:0;
}
.box {
    background:#2c2f33;
    padding:30px;
    border-radius:12px;
    width:300px;
    text-align:center;
}
input {
    padding:12px;
    width:85%;
    border:0;
    border-radius:6px;
    margin:12px 0;
    font-size:17px;
}
button {
    padding:12px;
    width:95%;
    border:0;
    border-radius:6px;
    background:#00ff7f;
    font-weight:bold;
    cursor:pointer;
}
.discord-login {
    display:block;background:#5865f2;color:white;text-decoration:none;
    padding:13px;border-radius:7px;font-weight:bold;margin:14px 0;
}
.hint {font-size:12px;color:#aaa;line-height:1.6;}
hr {border:0;border-top:1px solid #555;margin:20px 0;}
</style>
</head>
<body>
<div class="box">
<h2>🔒 AIしゅん管理パネル</h2>
<p>管理用PINを入力してください</p>
<form action="/login" method="POST">
<input type="password" name="pin"
placeholder="PINコード" required>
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

    if (!safeCompare(pin, ADMIN_PIN)) {
        return res.status(401).send(`
            <h2>PINが違います。</h2>
            <a href="/">戻る</a>
        `);
    }

    const secure = process.env.NODE_ENV === 'production';
    res.setHeader(
        'Set-Cookie',
        `admin_session=${encodeURIComponent(createSessionToken())}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${SESSION_MAX_AGE / 1000}${secure ? '; Secure' : ''}`
    );

    res.redirect('/dashboard');
});

// ======================================
// ログアウト
// ======================================

app.post('/logout', (req, res) => {
    clearSessionCookie(res);
    res.redirect('/');
});

// ======================================
// 統計API・サーバー一覧API
// ======================================

app.get('/api/guilds/:guildId/details', requireAdmin, async (req, res) => {
        res.setHeader(
        'Set-Cookie',
        `admin_session=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`
    );
}

// ======================================
// スラッシュコマンド
// ======================================

const commands = [
    new SlashCommandBuilder()
        .setName('ここで話さない')
        .setDescription('このチャンネルでの自動返信を停止'),

    new SlashCommandBuilder()
        .setName('ここで話す')
        .setDescription('このチャンネルで自動返信を有効化')
        .addBooleanOption(option =>
            option.setName('メンションなし')
                .setDescription('メンションなしでも返信する')
                .setRequired(false)
        )
        .addChannelOption(option =>
            option.setName('チャンネル')
                .setDescription('対象チャンネル')
                .setRequired(false)
        )
        .addIntegerOption(option =>
            option.setName('確率')
                .setDescription('返信確率')
                .setMinValue(1)
                .setMaxValue(100)
                .setRequired(false)
        ),

    new SlashCommandBuilder()
        .setName('確率変えよー')
        .setDescription('返信確率を変更')
        .addIntegerOption(option =>
            option.setName('確率')
                .setDescription('返信確率')
                .setMinValue(1)
                .setMaxValue(100)
                .setRequired(true)
        ),

    new SlashCommandBuilder()
        .setName('今どんなかんじ')
        .setDescription('Botの状態を確認'),

    new SlashCommandBuilder()
        .setName('ステータス')
        .setDescription('Botの表示ステータスを変更')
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

async function registerSlashCommands(botUserId) {
    const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
    await rest.put(
        Routes.applicationCommands(botUserId),
        { body: commands }
    );
    hasRegisteredCommandsOnce = true;
    console.log(`スラッシュコマンド登録完了（起動から ${elapsedFromBoot()}）`);
}

// ======================================
// Bot起動
// ======================================

async function startBot() {
    if (client.isReady()) {
        botState = 'running';
        return;
    }

    if (loginPromise) {
        await loginPromise;
        return;
    }

    botState = 'starting';
    botLastError = '';

    console.log(`Discordログイン開始（起動から ${elapsedFromBoot()}）`);

    const promise = client.login(DISCORD_TOKEN);
    loginPromise = promise;

    try {
        await promise;


        botState = client.isReady() ? 'running' : 'starting';

    } catch (error) {
        botState = 'stopped';
        botStartedAt = null;
        botLastError = error.message || String(error);

        throw error;

    } finally {
        if (loginPromise === promise) {
            loginPromise = null;
        }
    }
}

// ======================================
// Discord Ready
// ======================================

client.on('clientReady', async () => {
    botState = 'running';
    botStartedAt = Date.now();
    botLastError = '';
    refreshDiscordApiPing();

    console.log(`${client.user.tag} がログインしました！（起動から ${elapsedFromBoot()}）`);

    client.user.setPresence({
        activities: [{
            name: currentActivityText,
            type: currentActivityType
        }],
        status: currentOnlineStatus
    });

    if (REGISTER_COMMANDS || !hasRegisteredCommandsOnce) {
        registerSlashCommands(client.user.id).catch(error => {
            console.error('コマンド登録エラー:', error);
        });
    }
});

client.on('ready', () => {
    client.emit('clientReady');
});

setInterval(() => {
    if (client.isReady() && Date.now() - discordApiPingCheckedAt >= 30000) refreshDiscordApiPing();
}, 5000).unref();

client.on('guildCreate', guild => {
    stats.totalAuthCount++;
    console.log(`サーバーに導入: ${guild.name}`);
});

client.on('guildDelete', guild => {
    console.log(`サーバーから退出: ${guild.name}`);
});

// ======================================
// スラッシュコマンド処理
// ======================================

client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand()) return;
    if (!client.isReady()) return;

    stats.totalCommandsExecuted++;

    const commandName = interaction.commandName;
    const channelId = interaction.channelId;

    try {
        if (commandName === 'ここで話さない') {
            channelSettings.delete(channelId);

            await interaction.reply(
                '了解！このチャンネルでは自動返信を停止するね。'
            );
        }

        else if (commandName === 'ここで話す') {
            const target =
                interaction.options.getChannel('チャンネル') ||
                interaction.channel;

            const enabled =
                interaction.options.getBoolean('メンションなし') ?? true;

            const probability =
                interaction.options.getInteger('確率') ?? 100;

            channelSettings.set(target.id, {
                enabled,
                probability
            });

            await interaction.reply(
                `自動返信を設定したよ！確率: ${probability}%`
            );
        }

        else if (commandName === '確率変えよー') {
            const probability =
                interaction.options.getInteger('確率');

            channelSettings.set(channelId, {
                enabled: true,
                probability
            });

            await interaction.reply(
                `返信確率を ${probability}% に変更したよ！`
            );
        }

        else if (commandName === '今どんなかんじ') {
            const embed = new EmbedBuilder()
                .setColor(0x00ff7f)
                .setTitle('🤖 AIしゅんの状態')
                .addFields(
                    {
                        name: '応答速度',
                        value: `${client.ws.ping} ms`,
                        inline: true
                    },
                    {
                        name: '起動時間',
                        value: formatUptime(getUptimeSeconds()),
                        inline: true
                    },
                    {
                        name: '導入サーバー',
                        value: `${client.guilds.cache.size} サーバー`,
                        inline: true
                    },
                    {
                        name: '総送信数',
                        value: `${stats.totalSentMessages} 件`,
                        inline: true
                    }
                );

            await interaction.reply({ embeds: [embed] });
        }

        else if (commandName === 'ステータス') {
            const text = interaction.options.getString('内容');
            const type = interaction.options.getString('種類') || 'Playing';
            const status = interaction.options.getString('オンライン状態');

            const types = {
                Playing: ActivityType.Playing,
                Watching: ActivityType.Watching,
                Listening: ActivityType.Listening,
                Competing: ActivityType.Competing
            };

            currentActivityText = text;
            currentActivityTypeName = Object.prototype.hasOwnProperty.call(types, type) ? type : 'Playing';
            currentActivityType = types[currentActivityTypeName];

            if (status) {
                currentOnlineStatus = status;
            }

            client.user.setPresence({
                activities: [{
                    name: currentActivityText,
                    type: currentActivityType
                }],
                status: currentOnlineStatus
            });

            await interaction.reply('ステータスを変更したよ！');
        }

    } catch (error) {
        console.error('コマンドエラー:', error);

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
    if (message.author.bot || !message.guild) return;

    stats.totalReceivedMessages++;

    const mentioned = message.mentions.has(client.user);
    let repliedToBot = false;

    if (message.reference?.messageId) {
        try {
            const replied = await message.channel.messages.fetch(
                message.reference.messageId
            );

            repliedToBot = replied.author.id === client.user.id;
        } catch {}
    }

    const setting = channelSettings.get(message.channel.id);

    let shouldReply = mentioned || repliedToBot;

    if (!shouldReply && setting?.enabled) {
        shouldReply = Math.random() * 100 < setting.probability;
    }

    if (!shouldReply) return;

    if (!Array.isArray(messages) || messages.length === 0) return;

    const reply = messages[
        Math.floor(Math.random() * messages.length)
    ];

    if (typeof reply !== 'string' || !reply.trim()) return;

    try {
        await message.channel.sendTyping();
        await message.reply(reply);
        stats.totalSentMessages++;
    } catch (error) {
        console.error('返信エラー:', error);
    }
});

// ======================================
// ログイン画面
// ======================================

app.get('/', (req, res) => {
    if (verifySession(req)) {
        return res.redirect('/dashboard');
    }

    res.send(`
<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AIしゅん ログイン</title>
<style>
body {
    background:#1e1e1e;
    color:white;
    font-family:sans-serif;
    display:flex;
    justify-content:center;
    align-items:center;
    min-height:100vh;
    margin:0;
}
.box {
    background:#2c2f33;
    padding:30px;
    border-radius:12px;
    width:300px;
    text-align:center;
}
input {
    padding:12px;
    width:85%;
    border:0;
    border-radius:6px;
    margin:12px 0;
    font-size:17px;
}
button {
    padding:12px;
    width:95%;
    border:0;
    border-radius:6px;
    background:#00ff7f;
    font-weight:bold;
    cursor:pointer;
}
.discord-login {
    display:block;background:#5865f2;color:white;text-decoration:none;
    padding:13px;border-radius:7px;font-weight:bold;margin:14px 0;
}
.hint {font-size:12px;color:#aaa;line-height:1.6;}
hr {border:0;border-top:1px solid #555;margin:20px 0;}
</style>
</head>
<body>
<div class="box">
<h2>🔒 AIしゅん管理パネル</h2>
<p>管理用PINを入力してください</p>
<form action="/login" method="POST">
<input type="password" name="pin"
placeholder="PINコード" required>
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

    if (!safeCompare(pin, ADMIN_PIN)) {
        return res.status(401).send(`
            <h2>PINが違います。</h2>
            <a href="/">戻る</a>
        `);
    }

    const secure = process.env.NODE_ENV === 'production';
    res.setHeader(
        'Set-Cookie',
        `admin_session=${encodeURIComponent(createSessionToken())}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${SESSION_MAX_AGE / 1000}${secure ? '; Secure' : ''}`
    );

    res.redirect('/dashboard');
});

// ======================================
// ログアウト
// ======================================

app.post('/logout', (req, res) => {
    clearSessionCookie(res);
    res.redirect('/');
});

// ======================================
// 統計API・サーバー一覧API
// ======================================

app.get('/api/guilds/:guildId/details', requireAdmin, async (req, res) => {
        try {
        if (!client.isReady()) return res.status(503).json({ error: 'Bot未接続です。' });
        const guild = client.guilds.cache.get(req.params.guildId);
        if (!guild) return res.status(404).json({ error: 'サーバーが見つかりません。' });

        const channels = [...guild.channels.cache.values()];
        const members = [...guild.members.cache.values()];
        const botMember = await guild.members.fetch(client.user.id);
        const channelTypes = require('discord.js').ChannelType;
        const textCount = channels.filter(c => [channelTypes.GuildText, channelTypes.GuildAnnouncement, channelTypes.GuildForum, channelTypes.GuildMedia].includes(c.type)).length;
        const voiceCount = channels.filter(c => [channelTypes.GuildVoice, channelTypes.GuildStageVoice].includes(c.type)).length;
        const categoryCount = channels.filter(c => c.type === channelTypes.GuildCategory).length;
        const threadCount = channels.filter(c => c.isThread?.()).length;
        const onlineCached = members.filter(m => m.presence && m.presence.status !== 'offline').length;
        const botCount = members.filter(m => m.user.bot).length;
        const widgetSettings = await guild.fetchWidgetSettings().catch(() => null);
        const widget = await guild.fetchWidget().catch(() => null);

        res.setHeader('Cache-Control', 'no-store');
        res.json({
            guild: { id: guild.id, name: guild.name, ownerId: guild.ownerId },
            statuses: [
                { label: 'メンバー数', value: guild.memberCount ?? members.length },
                { label: 'オンライン人数（キャッシュ）', value: onlineCached },
                { label: 'Bot人数（キャッシュ）', value: botCount },
                { label: '人間の人数（キャッシュ）', value: members.length - botCount },
                { label: 'ロール数', value: guild.roles.cache.size },
                { label: 'チャンネル総数', value: channels.length },
                { label: 'テキスト系チャンネル', value: textCount },
                { label: 'ボイス系チャンネル', value: voiceCount },
                { label: 'カテゴリー数', value: categoryCount },
                { label: 'スレッド数', value: threadCount },
                { label: 'カスタム絵文字数', value: guild.emojis.cache.size },
                { label: 'スタンプ数', value: guild.stickers.cache.size },
                { label: 'サーバーブーストレベル', value: guild.premiumTier },
                { label: 'ブースト数', value: guild.premiumSubscriptionCount ?? '取得不可' },
                { label: '認証レベル', value: guild.verificationLevel },
                { label: '不適切なコンテンツフィルター', value: guild.explicitContentFilter },
                { label: '2段階認証要件', value: guild.mfaLevel },
                { label: 'サーバー言語', value: guild.preferredLocale },
                { label: 'カスタム招待コード', value: guild.vanityURLCode || '未設定' },
                { label: 'AFKチャンネル', value: guild.afkChannel?.name || '未設定' },
                { label: 'システムチャンネル', value: guild.systemChannel?.name || '未設定' },
                { label: 'ルールチャンネル', value: guild.rulesChannel?.name || '未設定' },
                { label: 'コミュニティ更新チャンネル', value: guild.publicUpdatesChannel?.name || '未設定' },
                { label: 'サーバー作成日', value: guild.createdAt.toLocaleDateString('ja-JP') },
                { label: '最大メンバー数', value: guild.maximumMembers ?? '取得不可' },
                { label: 'サーバー機能数', value: guild.features.length },
                { label: 'サーバー説明', value: guild.description || '未設定' }
            ],
            ownerId: guild.ownerId,
            widgetSettings: widgetSettings ? { enabled: widgetSettings.enabled, channelId: widgetSettings.channelId || null } : null,
            widgetJson: widget ? {
                id: widget.id,
                name: widget.name,
                instant_invite: widget.instantInvite || null,
                channels: [...widget.channels.values()].map(c => ({ id: c.id, name: c.name, position: c.position })),
                members: [...widget.members.values()].map(m => ({ id: m.id, username: m.username, status: m.status }))
            } : null,
            widgetJsonUrl: `https://discord.com/api/guilds/${guild.id}/widget.json`,
            botRoles: botMember.roles.cache.filter(role => role.id !== guild.id).map(role => ({
                id: role.id,
                name: role.name,
                color: role.hexColor,
                position: role.position,
                permissions: role.permissions.toArray()
            }))
        });
    } catch (error) {
        console.error('サーバー詳細取得エラー:', error);
        res.status(500).json({ error: 'サーバー詳細を取得できませんでした。' });
    }
});

app.get('/api/stats', requireAdmin, async (req, res) => {
    if (client.isReady() && Date.now() - discordApiPingCheckedAt >= 30000) await refreshDiscordApiPing();
    const memory = process.memoryUsage();

    const guilds = client.isReady()
        ? client.guilds.cache.map(guild => ({
            id: guild.id,
            name: guild.name,
            memberCount: guild.memberCount
        }))
        : [];

    res.setHeader('Cache-Control', 'no-store');

    res.json({
        botState,
        discordConnected: client.isReady(),
        botLastError,

        ping: client.isReady() ? client.ws.ping : 0,
        gatewayPing: client.isReady() ? client.ws.ping : null,
        discordApiPing,
        gatewayStatus: client.isReady() ? '接続中' : '切断中',

        uptimeSeconds: getUptimeSeconds(),
        uptimeText: formatUptime(getUptimeSeconds()),

        onlineStatus: currentOnlineStatus,
        activityText: currentActivityText,
        activityType: currentActivityTypeName,

        totalSentMessages: stats.totalSentMessages,
        totalReceivedMessages: stats.totalReceivedMessages,
        totalCommandsExecuted: stats.totalCommandsExecuted,
        totalAuthCount: stats.totalAuthCount,

        guildCount: guilds.length,
        userCount: guilds.reduce(
            (total, guild) => total + guild.memberCount,
            0
        ),

        guilds,
        adminUser: 'PINログイン',
        botUsername: client.isReady() ? client.user.tag : '未接続',

        rssMB: (memory.rss / 1024 / 1024).toFixed(2),

        activeChannelsCount: channelSettings.size,

        logs: logs.slice(0, 30)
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


        if (
            typeof req.body.newActivity === 'string' &&
            req.body.newActivity.trim()
        ) {
            currentActivityText = req.body.newActivity.trim().slice(0, 128);
        }

        const activityTypes = {
            Playing: ActivityType.Playing,
            Watching: ActivityType.Watching,
            Listening: ActivityType.Listening,
            Competing: ActivityType.Competing
        };

        if (Object.prototype.hasOwnProperty.call(activityTypes, req.body.newActivityType)) {
            currentActivityTypeName = req.body.newActivityType;
            currentActivityType = activityTypes[currentActivityTypeName];
        }

        if (
            ['online', 'idle', 'dnd', 'invisible']
                .includes(req.body.newOnlineStatus)
        ) {
            currentOnlineStatus = req.body.newOnlineStatus;
        }

        if (client.isReady()) {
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

    res.redirect('/dashboard');
});

// ======================================
// 管理パネル
// ======================================

app.get('/admin', requireAdmin, (req, res) => res.redirect('/dashboard'));

app.get('/dashboard', requireAdmin, (req, res) => {
    res.send(`
<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AIしゅん 管理パネル</title>

<style>
body {
    font-family:sans-serif;
    background:#1e1e1e;
    color:white;
    padding:20px;
    max-width:850px;
    margin:auto;
    transition:padding .2s ease, max-width .2s ease;
}
body.mobile-mode {
    max-width:520px;
    padding:10px;
    font-size:16px;
}
.mobile-mode .card {
    padding:14px;
    margin-bottom:12px;
}
.mobile-mode .grid {
    grid-template-columns:1fr;
}
.mobile-mode .btn-group {
    flex-direction:column;
}
.mobile-mode .btn-group form {
    width:100%;
}
.mobile-mode .btn-group button,
.mobile-mode button {
    min-height:46px;
    font-size:15px;
}
.mobile-mode input,
.mobile-mode select {
    width:100%;
    min-height:44px;
    font-size:16px;
}
.mobile-mode #serverSelect {
    width:100%;
}
.mobile-mode .console {
    max-height:220px;
    height:auto;
}
.mobile-mode h1 {
    font-size:24px;
}
#mobileModeToggle {
    position:sticky;
    top:8px;
    z-index:20;
    box-shadow:0 3px 12px #0006;
}
@media (max-width:600px) {
    body { padding:10px; }
    .card { padding:14px; }
    .grid { grid-template-columns:1fr; }
    .btn-group form { min-width:100%; }
    input, select { max-width:100%; }
}
h1 { color:#00ff7f; }
h3 {
    color:#00ff7f;
    border-bottom:1px solid #444;
    padding-bottom:8px;
}
.card {
    background:#2c2f33;
    padding:20px;
    border-radius:10px;
    margin-bottom:18px;
}
.grid {
    display:grid;
    grid-template-columns:repeat(auto-fit,minmax(180px,1fr));
    gap:10px;
        try {
        if (!client.isReady()) return res.status(503).json({ error: 'Bot未接続です。' });
        const guild = client.guilds.cache.get(req.params.guildId);
        if (!guild) return res.status(404).json({ error: 'サーバーが見つかりません。' });

        const channels = [...guild.channels.cache.values()];
        const members = [...guild.members.cache.values()];
        const botMember = await guild.members.fetch(client.user.id);
        const channelTypes = require('discord.js').ChannelType;
        const textCount = channels.filter(c => [channelTypes.GuildText, channelTypes.GuildAnnouncement, channelTypes.GuildForum, channelTypes.GuildMedia].includes(c.type)).length;
        const voiceCount = channels.filter(c => [channelTypes.GuildVoice, channelTypes.GuildStageVoice].includes(c.type)).length;
        const categoryCount = channels.filter(c => c.type === channelTypes.GuildCategory).length;
        const threadCount = channels.filter(c => c.isThread?.()).length;
        const onlineCached = members.filter(m => m.presence && m.presence.status !== 'offline').length;
        const botCount = members.filter(m => m.user.bot).length;
        const widgetSettings = await guild.fetchWidgetSettings().catch(() => null);
        const widget = await guild.fetchWidget().catch(() => null);

        res.setHeader('Cache-Control', 'no-store');
        res.json({
            guild: { id: guild.id, name: guild.name, ownerId: guild.ownerId },
            statuses: [
                { label: 'メンバー数', value: guild.memberCount ?? members.length },
                { label: 'オンライン人数（キャッシュ）', value: onlineCached },
                { label: 'Bot人数（キャッシュ）', value: botCount },
                { label: '人間の人数（キャッシュ）', value: members.length - botCount },
                { label: 'ロール数', value: guild.roles.cache.size },
                { label: 'チャンネル総数', value: channels.length },
                { label: 'テキスト系チャンネル', value: textCount },
                { label: 'ボイス系チャンネル', value: voiceCount },
                { label: 'カテゴリー数', value: categoryCount },
                { label: 'スレッド数', value: threadCount },
                { label: 'カスタム絵文字数', value: guild.emojis.cache.size },
                { label: 'スタンプ数', value: guild.stickers.cache.size },
                { label: 'サーバーブーストレベル', value: guild.premiumTier },
                { label: 'ブースト数', value: guild.premiumSubscriptionCount ?? '取得不可' },
                { label: '認証レベル', value: guild.verificationLevel },
                { label: '不適切なコンテンツフィルター', value: guild.explicitContentFilter },
                { label: '2段階認証要件', value: guild.mfaLevel },
                { label: 'サーバー言語', value: guild.preferredLocale },
                { label: 'カスタム招待コード', value: guild.vanityURLCode || '未設定' },
                { label: 'AFKチャンネル', value: guild.afkChannel?.name || '未設定' },
                { label: 'システムチャンネル', value: guild.systemChannel?.name || '未設定' },
                { label: 'ルールチャンネル', value: guild.rulesChannel?.name || '未設定' },
                { label: 'コミュニティ更新チャンネル', value: guild.publicUpdatesChannel?.name || '未設定' },
                { label: 'サーバー作成日', value: guild.createdAt.toLocaleDateString('ja-JP') },
                { label: '最大メンバー数', value: guild.maximumMembers ?? '取得不可' },
                { label: 'サーバー機能数', value: guild.features.length },
                { label: 'サーバー説明', value: guild.description || '未設定' }
            ],
            ownerId: guild.ownerId,
            widgetSettings: widgetSettings ? { enabled: widgetSettings.enabled, channelId: widgetSettings.channelId || null } : null,
            widgetJson: widget ? {
                id: widget.id,
                name: widget.name,
                instant_invite: widget.instantInvite || null,
                channels: [...widget.channels.values()].map(c => ({ id: c.id, name: c.name, position: c.position })),
                members: [...widget.members.values()].map(m => ({ id: m.id, username: m.username, status: m.status }))
            } : null,
            widgetJsonUrl: `https://discord.com/api/guilds/${guild.id}/widget.json`,
            botRoles: botMember.roles.cache.filter(role => role.id !== guild.id).map(role => ({
                id: role.id,
                name: role.name,
                color: role.hexColor,
                position: role.position,
                permissions: role.permissions.toArray()
            }))
        });
    } catch (error) {
        console.error('サーバー詳細取得エラー:', error);
        res.status(500).json({ error: 'サーバー詳細を取得できませんでした。' });
    }
});

app.get('/api/stats', requireAdmin, async (req, res) => {
    if (client.isReady() && Date.now() - discordApiPingCheckedAt >= 30000) await refreshDiscordApiPing();
    const memory = process.memoryUsage();

    const guilds = client.isReady()
        ? client.guilds.cache.map(guild => ({
            id: guild.id,
            name: guild.name,
            memberCount: guild.memberCount
        }))
        : [];

    res.setHeader('Cache-Control', 'no-store');

    res.json({
        botState,
        discordConnected: client.isReady(),
        botLastError,

        ping: client.isReady() ? client.ws.ping : 0,
        gatewayPing: client.isReady() ? client.ws.ping : null,
        discordApiPing,
        gatewayStatus: client.isReady() ? '接続中' : '切断中',

        uptimeSeconds: getUptimeSeconds(),
        uptimeText: formatUptime(getUptimeSeconds()),

        onlineStatus: currentOnlineStatus,
        activityText: currentActivityText,
        activityType: currentActivityTypeName,

        totalSentMessages: stats.totalSentMessages,
        totalReceivedMessages: stats.totalReceivedMessages,
        totalCommandsExecuted: stats.totalCommandsExecuted,
        totalAuthCount: stats.totalAuthCount,

        guildCount: guilds.length,
        userCount: guilds.reduce(
            (total, guild) => total + guild.memberCount,
            0
        ),

        guilds,
        adminUser: 'PINログイン',
        botUsername: client.isReady() ? client.user.tag : '未接続',

        rssMB: (memory.rss / 1024 / 1024).toFixed(2),

        activeChannelsCount: channelSettings.size,

        logs: logs.slice(0, 30)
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


        if (
            typeof req.body.newActivity === 'string' &&
            req.body.newActivity.trim()
        ) {
            currentActivityText = req.body.newActivity.trim().slice(0, 128);
        }

        const activityTypes = {
            Playing: ActivityType.Playing,
            Watching: ActivityType.Watching,
            Listening: ActivityType.Listening,
            Competing: ActivityType.Competing
        };

        if (Object.prototype.hasOwnProperty.call(activityTypes, req.body.newActivityType)) {
            currentActivityTypeName = req.body.newActivityType;
            currentActivityType = activityTypes[currentActivityTypeName];
        }

        if (
            ['online', 'idle', 'dnd', 'invisible']
                .includes(req.body.newOnlineStatus)
        ) {
            currentOnlineStatus = req.body.newOnlineStatus;
        }

        if (client.isReady()) {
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

    res.redirect('/dashboard');
});

// ======================================
// 管理パネル
// ======================================

app.get('/admin', requireAdmin, (req, res) => res.redirect('/dashboard'));

app.get('/dashboard', requireAdmin, (req, res) => {
    res.send(`
<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AIしゅん 管理パネル</title>

<style>
body {
    font-family:sans-serif;
    background:#1e1e1e;
    color:white;
    padding:20px;
    max-width:850px;
    margin:auto;
    transition:padding .2s ease, max-width .2s ease;
}
body.mobile-mode {
    max-width:520px;
    padding:10px;
    font-size:16px;
}
.mobile-mode .card {
    padding:14px;
    margin-bottom:12px;
}
.mobile-mode .grid {
    grid-template-columns:1fr;
}
.mobile-mode .btn-group {
    flex-direction:column;
}
.mobile-mode .btn-group form {
    width:100%;
}
.mobile-mode .btn-group button,
.mobile-mode button {
    min-height:46px;
    font-size:15px;
}
.mobile-mode input,
.mobile-mode select {
    width:100%;
    min-height:44px;
    font-size:16px;
}
.mobile-mode #serverSelect {
    width:100%;
}
.mobile-mode .console {
    max-height:220px;
    height:auto;
}
.mobile-mode h1 {
    font-size:24px;
}
#mobileModeToggle {
    position:sticky;
    top:8px;
    z-index:20;
    box-shadow:0 3px 12px #0006;
}
@media (max-width:600px) {
    body { padding:10px; }
    .card { padding:14px; }
    .grid { grid-template-columns:1fr; }
    .btn-group form { min-width:100%; }
    input, select { max-width:100%; }
}
h1 { color:#00ff7f; }
h3 {
    color:#00ff7f;
    border-bottom:1px solid #444;
    padding-bottom:8px;
}
.card {
    background:#2c2f33;
    padding:20px;
    border-radius:10px;
    margin-bottom:18px;
}
.grid {
    display:grid;
    grid-template-columns:repeat(auto-fit,minmax(180px,1fr));
    gap:10px;
    </div>

<div class="card">
<form action="/logout" method="POST">
<button class="logout">ログアウト</button>
</form>
</div>

<script>
const statusNames = {
    running: '🟢 起動中',
    starting: '🟡 起動処理中',
    stopped: '⚫ 停止中'
};

const onlineNames = {
    online: '🟢 オンライン',
    idle: '🌙 退席中',
    dnd: '⛔ 取り込み中',
    invisible: '⚫ オフライン表示'
};

function setText(id, value) {
    const element = document.getElementById(id);
    if (element) element.textContent = value ?? '';
}

let loadedDetailGuildId = '';
async function loadGuildDetails(guildId) {
    const box = document.getElementById('guildDetails');
    if (!guildId) {
        loadedDetailGuildId = '';
        box.textContent = 'サーバーを選択してください。';
        return;
    }
    box.textContent = 'サーバー詳細を読み込み中...';
    try {
        const response = await fetch('/api/guilds/' + encodeURIComponent(guildId) + '/details', { cache: 'no-store' });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '取得に失敗しました');
        loadedDetailGuildId = guildId;
        box.replaceChildren();
        const heading = document.createElement('h4');
        heading.textContent = '📊 ' + data.guild.name + ' のステータス（27項目）';
        box.appendChild(heading);
        const grid = document.createElement('div'); grid.className = 'grid';
        data.statuses.forEach(item => {
            const stat = document.createElement('div'); stat.className = 'stat';
            const label = document.createElement('strong'); label.textContent = item.label;
            const value = document.createElement('span'); value.textContent = item.value;
            stat.append(label, value); grid.appendChild(stat);
        });
        box.appendChild(grid);
        const owner = document.createElement('p'); owner.className = 'small'; owner.textContent = 'サーバー所有者ID: ' + data.ownerId;
        box.appendChild(owner);
        const widgetTitle = document.createElement('h4'); widgetTitle.textContent = '🧩 widget.json'; box.appendChild(widgetTitle);
        const widgetState = document.createElement('p'); widgetState.textContent = 'Widget: ' + (data.widgetSettings ? (data.widgetSettings.enabled ? '有効' : '無効') : '設定を取得できません'); box.appendChild(widgetState);
        const widgetLink = document.createElement('a'); widgetLink.href = data.widgetJsonUrl; widgetLink.target = '_blank'; widgetLink.rel = 'noopener noreferrer'; widgetLink.textContent = 'widget.json を開く'; widgetLink.style.color = '#00ff7f'; box.appendChild(widgetLink);
        const widgetPre = document.createElement('pre'); widgetPre.className = 'console'; widgetPre.textContent = data.widgetJson ? JSON.stringify(data.widgetJson, null, 2) : 'Widgetが無効、またはDiscordから取得できませんでした。'; box.appendChild(widgetPre);
        const roleTitle = document.createElement('h4'); roleTitle.textContent = '🤖 AIしゅんに付与されているロール'; box.appendChild(roleTitle);
        if (!data.botRoles.length) { const none = document.createElement('p'); none.textContent = '付与されているロールはありません。'; box.appendChild(none); }
        data.botRoles.forEach(role => {
            const line = document.createElement('div'); line.className = 'server-info';
            line.textContent = role.name + ' / ID: ' + role.id + ' / 権限: ' + (role.permissions.join(', ') || 'なし');
            box.appendChild(line);
        });
    } catch (error) {
        loadedDetailGuildId = '';
        box.textContent = '詳細取得エラー: ' + error.message;
    }
}

async function updateStats() {
    try {
        const response = await fetch('/api/stats', {
            cache: 'no-store',
            credentials: 'same-origin'
        });

        if (response.status === 401) {
            location.href = '/';
            return;
        }

        if (!response.ok) return;

        const data = await response.json();

        setText('adminUser', data.adminUser);
        setText('botUsername', data.botUsername);
        setText('botState',
            statusNames[data.botState] || data.botState);

        setText('discordConnected',
            data.discordConnected ? '🟢 接続中' : '⚫ 未接続');

        setText('botLastError',
            data.botLastError ? 'エラー: ' + data.botLastError : '');

        setText('uptimeText', data.uptimeText);
        setText('ping', data.gatewayPing == null ? '未接続' : data.gatewayPing + ' ms');
        setText('discordApiPing', data.discordApiPing == null ? '測定失敗' : data.discordApiPing + ' ms');
        setText('gatewayStatus', data.gatewayStatus || '不明');
        setText('onlineStatus',
            onlineNames[data.onlineStatus] || data.onlineStatus);

        setText('activityText', data.activityText + ' (' + ({Playing: 'プレイ中', Watching: '視聴中', Listening: '再生中', Competing: '参戦中'}[data.activityType] || 'プレイ中') + ')');
        const activityTypeSelect = document.querySelector('select[name="newActivityType"]');
        if (activityTypeSelect && data.activityType) activityTypeSelect.value = data.activityType;
        setText('guildCount', data.guildCount);
        setText('userCount', data.userCount);

        setText('totalSentMessages', data.totalSentMessages);
        setText('totalReceivedMessages', data.totalReceivedMessages);
        setText('totalCommandsExecuted', data.totalCommandsExecuted);

        setText('rssMB', data.rssMB + ' MB');

        // サーバー一覧
        const guilds = Array.isArray(data.guilds)
            ? data.guilds
            : [];

        setText('serverCount', guilds.length);

        const serverList = document.getElementById('serverList');
        const serverSelect = document.getElementById('serverSelect');
        const previousSelection = serverSelect.value;
        serverSelect.replaceChildren();
        const defaultOption = document.createElement('option');
        defaultOption.value = '';
        defaultOption.textContent = '導入サーバーを選択';
        serverSelect.appendChild(defaultOption);
        guilds.forEach(guild => {
            const option = document.createElement('option');
            option.value = guild.id;
            option.textContent = guild.name;
            serverSelect.appendChild(option);
        });
        serverSelect.value = previousSelection;
        serverList.replaceChildren();

        if (!data.discordConnected) {
            serverList.textContent =
                'Discordに接続できないためサーバー一覧を取得できません。';
        } else if (guilds.length === 0) {
            serverList.textContent =
                '導入サーバーはありません。';
        } else {
            const keyword = (document.getElementById('serverSearch').value || '').toLowerCase();
            const visibleGuilds = guilds.filter(guild =>
                (guild.name + ' ' + guild.id).toLowerCase().includes(keyword));
            visibleGuilds.forEach(guild => {
                const card = document.createElement('div');
                card.className = 'server';

                const name = document.createElement('div');
                name.className = 'server-name';
                name.textContent = '🏰 ' + guild.name;

                const id = document.createElement('div');
                id.className = 'server-info';
                id.textContent = 'ID: ' + guild.id;

                const members = document.createElement('div');
                members.className = 'server-info';
                members.textContent =
                    '👥 メンバー数: ' + guild.memberCount + '人';

                card.append(name, id, members);
                serverList.appendChild(card);
            });
        }

        const selectedGuild = guilds.find(guild => guild.id === serverSelect.value);
        if (selectedGuild && loadedDetailGuildId !== selectedGuild.id) loadGuildDetails(selectedGuild.id);
        if (!selectedGuild) loadGuildDetails('');
        setText('selectedServerInfo', selectedGuild
            ? '選択中: ' + selectedGuild.name + ' / ID: ' + selectedGuild.id + ' / メンバー: ' + selectedGuild.memberCount + '人'
            : 'サーバーを選択すると詳細を表示します。');

        // ログ
        const logBox = document.getElementById('logs');
        logBox.textContent = Array.isArray(data.logs)
            ? data.logs.join('\\n')
            : '';

    } catch (error) {
        console.error('更新エラー:', error);
    }
}

// スマホモード切り替え（ブラウザに設定を保存）
const mobileModeToggle = document.getElementById('mobileModeToggle');
function setMobileMode(enabled) {
    document.body.classList.toggle('mobile-mode', enabled);
    mobileModeToggle.textContent = enabled
        ? '📱 スマホモード：ON（通常表示に戻す）'
        : '📱 スマホモード：OFF';
    mobileModeToggle.setAttribute('aria-pressed', String(enabled));
    try {
        localStorage.setItem('aiShunMobileMode', enabled ? 'on' : 'off');
    } catch (error) {
        console.warn('スマホモード設定を保存できませんでした:', error);
    }
}

let savedMobileMode = false;
try {
    savedMobileMode = localStorage.getItem('aiShunMobileMode') === 'on';
} catch (error) {
    savedMobileMode = false;
}
setMobileMode(savedMobileMode);
mobileModeToggle.addEventListener('click', () => {
    setMobileMode(!document.body.classList.contains('mobile-mode'));
});

let refreshTimer = setInterval(updateStats, 1000);
updateStats();

document.getElementById('autoRefresh').addEventListener('change', event => {
    clearInterval(refreshTimer);
    if (event.target.checked) {
        refreshTimer = setInterval(updateStats, 1000);
        updateStats();
    }
});
document.getElementById('serverSearch').addEventListener('input', updateStats);
document.getElementById('serverSelect').addEventListener('change', updateStats);
document.getElementById('themeSelect').addEventListener('change', event => {
    const light = event.target.value === 'light';
    document.body.style.background = light ? '#f2f3f5' : '#1e1e1e';
    document.body.style.color = light ? '#202225' : '#fff';
    document.querySelectorAll('.card').forEach(card => {
        card.style.background = light ? '#fff' : '#2c2f33';
        card.style.color = light ? '#202225' : '#fff';
    });
});
</script>

</body>
</html>
    `);
});

// ======================================
// Webサーバー
// ======================================

app.get('/ping', (req, res) => {
    res.status(200).send('OK');
});

// ======================================
// Discord接続エラー
// ======================================

client.on('error', error => {
    botLastError = error.message || String(error);
    console.error('Discord Clientエラー:', botLastError);
});

client.on('shardDisconnect', () => {
    botState = 'stopped';
    botStartedAt = null;
    console.log('Discordとの接続が切断されました。');
});

// ======================================
// サーバー & Bot自動起動
// ======================================

app.listen(PORT, () => {
    console.log(`Webサーバー起動: ${PORT}（起動から ${elapsedFromBoot()}）`);
});

startBot().catch(error => {
    console.error('Bot起動エラー:', error);
});
