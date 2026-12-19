const {
    Client,
    GatewayIntentBits,
    REST,
    Routes,
    SlashCommandBuilder,
    EmbedBuilder,
    ActivityType,
    PermissionFlagsBits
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

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const ADMIN_PIN = process.env.ADMIN_PIN;
const SESSION_SECRET = process.env.SESSION_SECRET;

if (!DISCORD_TOKEN) throw new Error('DISCORD_TOKEN が設定されていません。');
if (!ADMIN_PIN) throw new Error('ADMIN_PIN が設定されていません。');
if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
    throw new Error('SESSION_SECRET は32文字以上で設定してください。');
}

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
    if (!client.isReady()) {
        discordApiPing = null;
        return;
    }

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
const statusPanelTimers = new Map();
const MAX_HISTORY_BARS = 60;
const statusHistory = []; // true = 稼働中(緑), false = 停止中(赤)

setInterval(() => {
    statusHistory.push(client.isReady());
    if (statusHistory.length > MAX_HISTORY_BARS) {
        statusHistory.shift();
    }
}, 1000).unref();

const stats = {
    totalSentMessages: 0,
    totalReceivedMessages: 0,
    totalCommandsExecuted: 0,
    totalAuthCount: 0
};

const logs = [];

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

    if (logs.length > 100) logs.pop();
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

function getUptimeSeconds() {
    if (!botStartedAt || !client.isReady()) return 0;
    return Math.floor((Date.now() - botStartedAt) / 1000);
}

function formatUptime(seconds) {
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remainingSeconds = seconds % 60;

    return `${days}日 ${hours}時間 ${minutes}分 ${remainingSeconds}秒`;
}

// PIN認証

const SESSION_MAX_AGE = 12 * 60 * 60 * 1000;

function safeCompare(a, b) {
    const first = Buffer.from(String(a));
    const second = Buffer.from(String(b));

    if (first.length !== second.length) return false;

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
        return res.status(401).json({
            error: 'ログインしてください'
        });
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

// スラッシュコマンド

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
        ),

    new SlashCommandBuilder()
        .setName('help')
        .setDescription('使えるコマンドの一覧を表示'),

    new SlashCommandBuilder()
        .setName('ping')
        .setDescription('Botの応答速度（Ping）を確認'),

    new SlashCommandBuilder()
        .setName('status_panel')
        .setDescription('【管理者専用】1秒ごとに自動更新するステータスパネルを表示')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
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

// Bot起動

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

// Discord Ready

async function onBotReady() {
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
}

client.on('ready', onBotReady);

setInterval(() => {
    if (
        client.isReady() &&
        Date.now() - discordApiPingCheckedAt >= 30000
    ) {
        refreshDiscordApiPing();
    }
}, 5000).unref();

client.on('guildCreate', guild => {
    stats.totalAuthCount++;
    console.log(`サーバーに導入: ${guild.name}`);
});

client.on('guildDelete', guild => {
    console.log(`サーバーから退出: ${guild.name}`);
});

function buildStatusPanelEmbed() {
    const memory = process.memoryUsage();
    const totalMembers = client.isReady()
        ? client.guilds.cache.reduce((total, guild) => total + (guild.memberCount || 0), 0)
        : 0;

    return new EmbedBuilder()
        .setColor(0x00ff7f)
        .setTitle('📊 AIしゅん ステータスパネル（1秒更新）')
        .addFields(
            { name: 'Bot状態', value: String(botState), inline: true },
            { name: '接続', value: client.isReady() ? '接続中' : '切断中', inline: true },
            { name: 'ユーザー名', value: client.isReady() ? client.user.tag : '未接続', inline: true },
            { name: 'Ping (WS)', value: client.isReady() ? `${client.ws.ping} ms` : '-', inline: true },
            { name: 'Ping (API)', value: discordApiPing !== null ? `${discordApiPing} ms` : '未計測', inline: true },
            { name: '起動時間', value: formatUptime(getUptimeSeconds()), inline: true },
            { name: 'サーバー数', value: `${client.isReady() ? client.guilds.cache.size : 0}`, inline: true },
            { name: '総メンバー数', value: `${totalMembers}`, inline: true },
            { name: '送信数', value: `${stats.totalSentMessages}`, inline: true },
            { name: '受信数', value: `${stats.totalReceivedMessages}`, inline: true },
            { name: 'コマンド実行', value: `${stats.totalCommandsExecuted}`, inline: true },
            { name: 'メモリ(RSS)', value: `${(memory.rss / 1024 / 1024).toFixed(2)} MB`, inline: true }
        )
        .setTimestamp();
}

// スラッシュコマンド処理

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

            currentActivityTypeName =
                Object.prototype.hasOwnProperty.call(types, type)
                    ? type
                    : 'Playing';

            currentActivityType = types[currentActivityTypeName];

            if (status) currentOnlineStatus = status;

            client.user.setPresence({
                activities: [{
                    name: currentActivityText,
                    type: currentActivityType
                }],
                status: currentOnlineStatus
            });

            await interaction.reply('ステータスを変更したよ！');
        }

        else if (commandName === 'help') {
            const embed = new EmbedBuilder()
                .setColor(0x00ff7f)
                .setTitle('📖 コマンド一覧')
                .setDescription('AIしゅんで使えるスラッシュコマンドだよ！')
                .addFields(
                    {
                        name: '/ここで話す',
                        value: '指定したチャンネルで自動返信を有効化するよ（メンションなし・確率・チャンネル指定可能）',
                        inline: false
                    },
                    {
                        name: '/ここで話さない',
                        value: 'このチャンネルでの自動返信を停止するよ',
                        inline: false
                    },
                    {
                        name: '/確率変えよー',
                        value: 'このチャンネルの返信確率を 1〜100% で変更するよ',
                        inline: false
                    },
                    {
                        name: '/今どんなかんじ',
                        value: 'Botの応答速度・起動時間・導入サーバー数・総送信数を表示するよ',
                        inline: false
                    },
                    {
                        name: '/ステータス',
                        value: 'Botのアクティビティ内容・種類・オンライン状態を変更するよ',
                        inline: false
                    },
                    {
                        name: '/ping',
                        value: 'Botの応答速度（WebSocket Ping / API Ping）を確認するよ',
                        inline: false
                    },
                    {
                        name: '/status_panel',
                        value: '【管理者専用】1秒ごとに自動更新するステータスパネルを表示するよ',
                        inline: false
                    },
                    {
                        name: '/help',
                        value: 'このコマンド一覧を表示するよ',
                        inline: false
                    }
                );

            await interaction.reply({ embeds: [embed] });
        }

        else if (commandName === 'ping') {
            const wsPing = client.ws.ping;
            const started = Date.now();
            await interaction.reply('🏓 計測中...');
            const roundTrip = Date.now() - started;

            const embed = new EmbedBuilder()
                .setColor(0x00ff7f)
                .setTitle('🏓 Pong!')
                .addFields(
                    { name: '往復遅延 (Round-Trip)', value: `${roundTrip} ms`, inline: true },
                    { name: 'WebSocket Ping', value: `${wsPing} ms`, inline: true },
                    { name: 'Discord API Ping', value: discordApiPing !== null ? `${discordApiPing} ms` : '未計測', inline: true }
                );

            await interaction.editReply({ content: '', embeds: [embed] });
        }

        else if (commandName === 'status_panel') {
            if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
                await interaction.reply({
                    content: 'このコマンドは管理者専用です。',
                    ephemeral: true
                });
                return;
            }

            // 同じチャンネルに既存の自動更新タイマーがあれば停止
            const prevTimer = statusPanelTimers.get(channelId);
            if (prevTimer) {
                clearInterval(prevTimer);
                statusPanelTimers.delete(channelId);
            }

            await interaction.reply({
                content: 'ステータスを表示されました',
                ephemeral: true
            });

            const panelMessage = await interaction.channel.send({
                embeds: [buildStatusPanelEmbed()]
            });

            const timer = setInterval(async () => {
                if (!client.isReady()) return;
                try {
                    await panelMessage.edit({ embeds: [buildStatusPanelEmbed()] });
                } catch (err) {
                    clearInterval(timer);
                    if (statusPanelTimers.get(channelId) === timer) {
                        statusPanelTimers.delete(channelId);
                    }
                }
            }, 1000);

            if (timer.unref) timer.unref();
            statusPanelTimers.set(channelId, timer);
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

// ランダム返信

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
// ログイン画面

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

// ログイン処理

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

// ログアウト

app.post('/logout', (req, res) => {
    clearSessionCookie(res);
    res.redirect('/');
});

// サーバー詳細API

app.get('/api/guilds/:guildId/details', requireAdmin, async (req, res) => {
    try {
        if (!client.isReady()) {
            return res.status(503).json({
                error: 'Bot未接続です。'
            });
        }

        const guild = client.guilds.cache.get(req.params.guildId);

        if (!guild) {
            return res.status(404).json({
                error: 'サーバーが見つかりません。'
            });
        }

        const channels = [...guild.channels.cache.values()];
        const members = [...guild.members.cache.values()];
        const botMember = await guild.members.fetch(client.user.id);
        const channelTypes = require('discord.js').ChannelType;

        const textCount = channels.filter(c =>
            [
                channelTypes.GuildText,
                channelTypes.GuildAnnouncement,
                channelTypes.GuildForum,
                channelTypes.GuildMedia
            ].includes(c.type)
        ).length;

        const voiceCount = channels.filter(c =>
            [
                channelTypes.GuildVoice,
                channelTypes.GuildStageVoice
            ].includes(c.type)
        ).length;

        const categoryCount = channels.filter(
            c => c.type === channelTypes.GuildCategory
        ).length;

        const threadCount = channels.filter(
            c => c.isThread?.()
        ).length;

        const onlineCached = members.filter(
            m => m.presence && m.presence.status !== 'offline'
        ).length;

        const botCount = members.filter(m => m.user.bot).length;

        const widgetSettings =
            await guild.fetchWidgetSettings().catch(() => null);

        const widget =
            await guild.fetchWidget().catch(() => null);

        res.setHeader('Cache-Control', 'no-store');

        res.json({
            guild: {
                id: guild.id,
                name: guild.name,
                ownerId: guild.ownerId
            },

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

            widgetSettings: widgetSettings
                ? {
                    enabled: widgetSettings.enabled,
                    channelId: widgetSettings.channelId || null
                }
                : null,

            widgetJson: widget ? {
                id: widget.id,
                name: widget.name,
                instant_invite: widget.instantInvite || null,

                channels: [...widget.channels.values()].map(c => ({
                    id: c.id,
                    name: c.name,
                    position: c.position
                })),

                members: [...widget.members.values()].map(m => ({
                    id: m.id,
                    username: m.username,
                    status: m.status
                }))
            } : null,

            widgetJsonUrl:
                `https://discord.com/api/guilds/${guild.id}/widget.json`,

            botRoles: botMember.roles.cache
                .filter(role => role.id !== guild.id)
                .map(role => ({
                    id: role.id,
                    name: role.name,
                    color: role.hexColor,
                    position: role.position,
                    permissions: role.permissions.toArray()
                }))
        });

    } catch (error) {
        console.error('サーバー詳細取得エラー:', error);

        res.status(500).json({
            error: 'サーバー詳細を取得できませんでした。'
        });
    }
});

// widget.json 取得API（サーバーIDを指定してJSONを取得）

app.get('/api/guilds/:guildId/widget.json', requireAdmin, async (req, res) => {
    try {
        const guildId = String(req.params.guildId || '').trim();
        if (!/^\d+$/.test(guildId)) {
            return res.status(400).json({ error: 'サーバーIDが不正です。' });
        }

        const guild = client.isReady() ? client.guilds.cache.get(guildId) : null;
        if (guild) {
            const widget = await guild.fetchWidget().catch(() => null);
            if (widget) {
                res.setHeader('Cache-Control', 'no-store');
                return res.json({
                    id: widget.id,
                    name: widget.name,
                    instant_invite: widget.instantInvite || null,
                    channels: [...widget.channels.values()].map(c => ({
                        id: c.id,
                        name: c.name,
                        position: c.position
                    })),
                    members: [...widget.members.values()].map(m => ({
                        id: m.id,
                        username: m.username,
                        status: m.status
                    }))
                });
            }
        }

        // フォールバック：Discord公開APIから直接 widget.json を取得
        const response = await fetch(`https://discord.com/api/guilds/${guildId}/widget.json`);
        if (!response.ok) {
            return res.status(response.status).json({
                error: 'widget.json を取得できませんでした（サーバーウィジェットが無効の可能性があります）。'
            });
        }
        const data = await response.json();
        res.setHeader('Cache-Control', 'no-store');
        res.json(data);
    } catch (error) {
        console.error('widget.json取得エラー:', error);
        res.status(500).json({ error: 'widget.json の取得中にエラーが発生しました。' });
    }
});

// 統計API・サーバー一覧API

app.get('/api/stats', requireAdmin, async (req, res) => {
    if (
        client.isReady() &&
        Date.now() - discordApiPingCheckedAt >= 30000
    ) {
        await refreshDiscordApiPing();
    }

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

        botUsername: client.isReady()
            ? client.user.tag
            : '未接続',

        rssMB: (memory.rss / 1024 / 1024).toFixed(2),

        activeChannelsCount: channelSettings.size,

        logs: logs.slice(0, 30)
    });
});

// 管理パネル操作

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
            currentActivityText =
                req.body.newActivity.trim().slice(0, 128);
        }

        const activityTypes = {
            Playing: ActivityType.Playing,
            Watching: ActivityType.Watching,
            Listening: ActivityType.Listening,
            Competing: ActivityType.Competing
        };

        if (
            typeof req.body.newActivityType === 'string' &&
            Object.prototype.hasOwnProperty.call(
                activityTypes,
                req.body.newActivityType
            )
        ) {
            currentActivityTypeName = req.body.newActivityType;
            currentActivityType = activityTypes[currentActivityTypeName];

            console.log(
                `アクティビティ種類を変更: ${currentActivityTypeName}`
            );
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

// 管理ダッシュボード画面

app.get('/dashboard', requireAdmin, (req, res) => {
    res.send(`
<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AIしゅん 管理ダッシュボード</title>
<style>
body {
    background:#1e1e1e;
    color:#fff;
    font-family:sans-serif;
    margin:0;
    padding:16px;
}
.header {
    display:flex;
    flex-wrap:wrap;
    justify-content:space-between;
    align-items:center;
    gap:10px;
    margin-bottom:16px;
}
.card {
    background:#2c2f33;
    border-radius:10px;
    padding:16px;
    margin-bottom:16px;
}
.grid {
    display:grid;
    grid-template-columns:repeat(auto-fit, minmax(180px, 1fr));
    gap:10px;
}
.server {
    background:#23272a;
    border-radius:8px;
    padding:10px;
    margin-top:8px;
}
.server-name { font-weight:bold; }
.server-info { font-size:13px; color:#ccc; }
button, select, input {
    padding:8px 12px;
    border-radius:6px;
    border:0;
    font-size:14px;
}
button {
    background:#00ff7f;
    color:#111;
    font-weight:bold;
    cursor:pointer;
}
pre {
    background:#111;
    color:#0f0;
    padding:10px;
    border-radius:8px;
    overflow:auto;
    max-height:260px;
    font-size:12px;
}
body.mobile-mode { padding:8px; font-size:14px; }
body.mobile-mode .grid { grid-template-columns:1fr; }
</style>
</head>
<body>

<div class="header">
    <h2>🤖 AIしゅん 管理ダッシュボード</h2>
    <div>
        <button type="button" id="mobileModeToggle">📱 スマホモード：OFF</button>
        <select id="themeSelect">
            <option value="dark">ダーク</option>
            <option value="light">ライト</option>
        </select>
        <label><input type="checkbox" id="autoRefresh" checked> 自動更新</label>
        <form action="/logout" method="POST" style="display:inline;">
            <button type="submit" style="background:#ff5555;color:#fff;">ログアウト</button>
        </form>
    </div>
</div>

<div class="card">
    <h3>ステータス</h3>
    <div class="grid">
        <div>Bot状態: <strong id="botState">-</strong></div>
        <div>接続: <strong id="gatewayStatus">-</strong></div>
        <div>ユーザー名: <strong id="botUsername">-</strong></div>
        <div>Ping (WS): <strong id="gatewayPing">-</strong></div>
        <div>Ping (API): <strong id="discordApiPing">-</strong></div>
        <div>起動時間: <strong id="uptimeText">-</strong></div>
        <div>サーバー数: <strong id="guildCount">-</strong></div>
        <div>総メンバー数: <strong id="userCount">-</strong></div>
        <div>送信数: <strong id="totalSentMessages">-</strong></div>
        <div>受信数: <strong id="totalReceivedMessages">-</strong></div>
        <div>コマンド実行: <strong id="totalCommandsExecuted">-</strong></div>
        <div>メモリ(RSS): <strong id="rssMB">-</strong></div>
    </div>
    <div id="botLastError" style="color:#ff7777;margin-top:8px;"></div>
</div>

<div class="card">
    <h3>操作パネル</h3>
    <form action="/admin" method="POST" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
        <input type="text" name="newActivity" placeholder="新しいステータス文字">
        <select name="newActivityType">
            <option value="Playing">プレイ中</option>
            <option value="Watching">視聴中</option>
            <option value="Listening">再生中</option>
            <option value="Competing">参戦中</option>
        </select>
        <select name="newOnlineStatus">
            <option value="online">オンライン</option>
            <option value="idle">退席中</option>
            <option value="dnd">取り込み中</option>
            <option value="invisible">オフライン表示</option>
        </select>
        <button type="submit" name="action" value="update-presence">ステータス更新</button>
        <button type="submit" name="action" value="bot-start">Bot起動</button>
    </form>
</div>

<div class="card">
    <h3>導入サーバー</h3>
    <input type="text" id="serverSearch" placeholder="サーバー名またはIDで検索" style="width:260px;margin-bottom:8px;">
    <select id="serverSelect" style="margin-bottom:8px;">
        <option value="">詳細を表示するサーバーを選択</option>
    </select>
    <div id="selectedServerInfo" class="server-info">サーバーを選択すると詳細を表示します。</div>
    <div id="serverDetails" style="margin-top:8px;"></div>
    <div id="serverList"></div>
</div>

<div class="card">
    <h3>ログ（最新30件）</h3>
    <pre id="logs"></pre>
</div>

<script>
let loadedDetailGuildId = '';

function setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value ?? '-';
}

async function loadGuildDetails(guildId) {
    const detailBox = document.getElementById('serverDetails');
    if (!guildId) {
        loadedDetailGuildId = '';
        detailBox.textContent = '';
        return;
    }

    loadedDetailGuildId = guildId;
    detailBox.textContent = '詳細を読み込み中...';

    try {
        const res = await fetch('/api/guilds/' + encodeURIComponent(guildId) + '/details');
        if (!res.ok) {
            detailBox.textContent = '詳細を取得できませんでした。';
            return;
        }
        const data = await res.json();
        detailBox.innerHTML = '';

        if (Array.isArray(data.statuses)) {
            const list = document.createElement('div');
            list.className = 'grid';
            data.statuses.forEach(item => {
                const div = document.createElement('div');
                div.className = 'server-info';
                div.textContent = item.label + ': ' + item.value;
                list.appendChild(div);
            });
            detailBox.appendChild(list);
        }

        const widgetSection = document.createElement('div');
        widgetSection.style.marginTop = '12px';

        const widgetTitle = document.createElement('h4');
        widgetTitle.textContent = 'widget.json';
        widgetTitle.style.margin = '8px 0 6px';
        widgetSection.appendChild(widgetTitle);

        if (data.widgetJsonUrl) {
            const link = document.createElement('a');
            link.href = data.widgetJsonUrl;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = 'Discord公式 widget.json を開く';
            link.style.color = '#00ff7f';
            link.style.marginRight = '12px';
            widgetSection.appendChild(link);
        }

        const apiLink = document.createElement('a');
        apiLink.href = '/api/guilds/' + encodeURIComponent(guildId) + '/widget.json';
        apiLink.target = '_blank';
        apiLink.rel = 'noopener noreferrer';
        apiLink.textContent = '管理API経由で widget.json を取得';
        apiLink.style.color = '#00d2ff';
        widgetSection.appendChild(apiLink);

        const widgetPre = document.createElement('pre');
        widgetPre.style.marginTop = '8px';
        widgetPre.textContent = data.widgetJson
            ? JSON.stringify(data.widgetJson, null, 2)
            : 'ウィジェットが無効か、取得できませんでした。';
        widgetSection.appendChild(widgetPre);

        detailBox.appendChild(widgetSection);
    } catch (error) {
        console.error('詳細取得エラー:', error);
        detailBox.textContent = '詳細取得エラーが発生しました。';
    }
}

async function updateStats() {
    try {
        const res = await fetch('/api/stats');
        if (res.status === 401) {
            window.location.href = '/';
            return;
        }
        const data = await res.json();

        setText('botState', data.botState);
        setText('gatewayStatus', data.gatewayStatus);
        setText('botUsername', data.botUsername);
        setText('gatewayPing', data.gatewayPing !== null ? data.gatewayPing + ' ms' : '-');
        setText('discordApiPing', data.discordApiPing !== null ? data.discordApiPing + ' ms' : '-');
        setText('uptimeText', data.uptimeText);
        setText('guildCount', data.guildCount);
        setText('userCount', data.userCount);
        setText('totalSentMessages', data.totalSentMessages);
        setText('totalReceivedMessages', data.totalReceivedMessages);
        setText('totalCommandsExecuted', data.totalCommandsExecuted);
        setText('rssMB', data.rssMB + ' MB');
        setText('botLastError', data.botLastError ? '最新エラー: ' + data.botLastError : '');

        const guilds = Array.isArray(data.guilds) ? data.guilds : [];
        const serverSelect = document.getElementById('serverSelect');
        const currentSelected = serverSelect.value;

        serverSelect.innerHTML = '<option value="">詳細を表示するサーバーを選択</option>';
        guilds.forEach(guild => {
            const opt = document.createElement('option');
            opt.value = guild.id;
            opt.textContent = guild.name + ' (' + guild.memberCount + '人)';
            serverSelect.appendChild(opt);
        });
        if (guilds.some(g => g.id === currentSelected)) {
            serverSelect.value = currentSelected;
        }

        const serverList = document.getElementById('serverList');
        serverList.innerHTML = '';

        if (guilds.length === 0) {
            serverList.textContent = '導入サーバーがありません。';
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

// ======================================
// ステータスパネル専用ページ (/status_panel)
// ======================================

app.get('/api/status_panel', async (req, res) => {
    if (
        client.isReady() &&
        Date.now() - discordApiPingCheckedAt >= 30000
    ) {
        await refreshDiscordApiPing();
    }

    const memory = process.memoryUsage();
    const totalMembers = client.isReady()
        ? client.guilds.cache.reduce((total, guild) => total + (guild.memberCount || 0), 0)
        : 0;

    res.setHeader('Cache-Control', 'no-store');
    res.json({
        botState,
        gatewayStatus: client.isReady() ? '接続中' : '切断中',
        botUsername: client.isReady() ? client.user.tag : '未接続',
        gatewayPing: client.isReady() ? client.ws.ping : null,
        discordApiPing,
        uptimeText: formatUptime(getUptimeSeconds()),
        guildCount: client.isReady() ? client.guilds.cache.size : 0,
        userCount: totalMembers,
        totalSentMessages: stats.totalSentMessages,
        totalReceivedMessages: stats.totalReceivedMessages,
        totalCommandsExecuted: stats.totalCommandsExecuted,
        rssMB: (memory.rss / 1024 / 1024).toFixed(2),
        statusHistory: statusHistory.slice(-MAX_HISTORY_BARS)
    });
});

app.get('/status_panel', (req, res) => {
    res.send(`
<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AIしゅん ステータスパネル</title>
<style>
body {
    background:#1e1e1e;
    color:#fff;
    font-family:sans-serif;
    margin:0;
    padding:20px;
}
.card {
    background:#2c2f33;
    border-radius:10px;
    padding:20px;
    max-width:720px;
    margin:0 auto;
}
h2 {
    margin-top:0;
}
.grid {
    display:grid;
    grid-template-columns:repeat(auto-fit, minmax(200px, 1fr));
    gap:12px;
}
.item {
    background:#23272a;
    border-radius:8px;
    padding:12px;
    font-size:14px;
}
.label {
    color:#bbb;
    font-size:12px;
    margin-bottom:4px;
}
.value {
    font-size:16px;
    font-weight:bold;
}
.uptime-box {
    margin-bottom:16px;
}
.uptime-header {
    display:flex;
    justify-content:space-between;
    font-size:13px;
    color:#bbb;
    margin-bottom:8px;
}
.status-bars {
    display:flex;
    align-items:center;
    gap:3px;
    height:34px;
}
.status-bar {
    flex:1;
    height:100%;
    border-radius:3px;
    background:#3a3e44;
    transition:background 0.2s;
}
.status-bar.up {
    background:#2ecc71;
}
.status-bar.down {
    background:#e74c3c;
}
</style>
</head>
<body>
<div class="card">
    <h2>📊 AIしゅん ステータスパネル</h2>
    <div class="uptime-box">
        <div class="uptime-header">
            <span>稼働ステータス（直近60回）</span>
            <span id="uptimePercent">稼働率: -</span>
        </div>
        <div class="status-bars" id="statusBars"></div>
    </div>
    <div class="grid">
        <div class="item"><div class="label">Bot状態</div><div class="value" id="botState">-</div></div>
        <div class="item"><div class="label">接続</div><div class="value" id="gatewayStatus">-</div></div>
        <div class="item"><div class="label">ユーザー名</div><div class="value" id="botUsername">-</div></div>
        <div class="item"><div class="label">Ping (WS)</div><div class="value" id="gatewayPing">-</div></div>
        <div class="item"><div class="label">Ping (API)</div><div class="value" id="discordApiPing">-</div></div>
        <div class="item"><div class="label">起動時間</div><div class="value" id="uptimeText">-</div></div>
        <div class="item"><div class="label">サーバー数</div><div class="value" id="guildCount">-</div></div>
        <div class="item"><div class="label">総メンバー数</div><div class="value" id="userCount">-</div></div>
        <div class="item"><div class="label">送信数</div><div class="value" id="totalSentMessages">-</div></div>
        <div class="item"><div class="label">受信数</div><div class="value" id="totalReceivedMessages">-</div></div>
        <div class="item"><div class="label">コマンド実行</div><div class="value" id="totalCommandsExecuted">-</div></div>
        <div class="item"><div class="label">メモリ(RSS)</div><div class="value" id="rssMB">-</div></div>
    </div>
</div>
<script>
function setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value ?? '-';
}

async function refreshPanel() {
    try {
        const res = await fetch('/api/status_panel');
        if (!res.ok) return;
        const data = await res.json();

        setText('botState', data.botState);
        setText('gatewayStatus', data.gatewayStatus);
        setText('botUsername', data.botUsername);
        setText('gatewayPing', data.gatewayPing !== null ? data.gatewayPing + ' ms' : '-');
        setText('discordApiPing', data.discordApiPing !== null ? data.discordApiPing + ' ms' : '未計測');
        setText('uptimeText', data.uptimeText);
        setText('guildCount', data.guildCount);
        setText('userCount', data.userCount);
        setText('totalSentMessages', data.totalSentMessages);
        setText('totalReceivedMessages', data.totalReceivedMessages);
        setText('totalCommandsExecuted', data.totalCommandsExecuted);
        setText('rssMB', data.rssMB + ' MB');

        const barsEl = document.getElementById('statusBars');
        const history = Array.isArray(data.statusHistory) ? data.statusHistory : [];
        const totalBars = 60;
        if (barsEl) {
            barsEl.innerHTML = '';
            const padCount = Math.max(0, totalBars - history.length);
            for (let i = 0; i < padCount; i++) {
                const bar = document.createElement('div');
                bar.className = 'status-bar';
                barsEl.appendChild(bar);
            }
            let upCount = 0;
            history.forEach(isUp => {
                if (isUp) upCount++;
                const bar = document.createElement('div');
                bar.className = 'status-bar ' + (isUp ? 'up' : 'down');
                bar.title = isUp ? '稼働中' : '切断中';
                barsEl.appendChild(bar);
            });
            const pct = history.length > 0 ? ((upCount / history.length) * 100).toFixed(1) : '-';
            setText('uptimePercent', history.length > 0 ? '稼働率: ' + pct + '%' : '稼働率: -');
        }
    } catch (error) {
        console.error('更新エラー:', error);
    }
}

refreshPanel();
setInterval(refreshPanel, 1000);
</script>
</body>
</html>
    `);
});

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
