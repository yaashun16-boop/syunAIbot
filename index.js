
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
</style>
</head>
</html>
`);
});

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
            currentActivityType =
                activityTypes[currentActivityTypeName];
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

// ダッシュボード表示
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
    background: #1e1e1e;
    color: white;
    font-family: sans-serif;
    padding: 20px;
    margin: 0;
}
.card {
    background: #2c2f33;
    padding: 20px;
    border-radius: 12px;
    margin-bottom: 15px;
}
button {
    padding: 12px 18px;
    border: 0;
    border-radius: 7px;
    cursor: pointer;
    margin: 5px;
    font-weight: bold;
}
.start {
    background: #00ff7f;
}
.logout {
    background: #ff5555;
    color: white;
}
input, select {
    padding: 10px;
    border-radius: 6px;
    margin: 5px;
}
</style>
</head>
<body>

<h1>🤖 AIしゅん管理パネル</h1>

<div class="card">
    <h2>Bot管理</h2>
    <p>Botの起動状態を管理できます。</p>

    <form action="/admin" method="POST">
        <button class="start" name="action"
            value="bot-start">Bot起動</button>
    </form>
</div>

<div class="card">
    <h2>Bot情報</h2>
    <div id="botInfo">読み込み中...</div>
</div>

<div class="card">
    <h2>サーバー一覧</h2>
    <input id="serverSearch"
        placeholder="サーバー検索">
    <select id="serverSelect">
        <option value="">サーバーを選択</option>
    </select>
    <div id="serverList"></div>
</div>

<div class="card">
    <h2>ステータス変更</h2>
    <form action="/admin" method="POST">
        <input name="newActivity"
            placeholder="表示する内容" maxlength="128">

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

        <button class="start" type="submit">
            変更する
        </button>
    </form>
</div>

<div class="card">
    <h2>ログ</h2>
    <pre id="logs">読み込み中...</pre>
</div>

<form action="/logout" method="POST">
    <button class="logout" type="submit">
        ログアウト
    </button>
</form>

<script>
async function updateStats() {
    try {
        const response = await fetch('/api/stats');

        if (!response.ok) {
            throw new Error('情報取得失敗');
        }

        const data = await response.json();

        document.getElementById('botInfo').textContent =
            '状態: ' + data.botState +
            ' / Bot: ' + data.botUsername +
            ' / サーバー数: ' + data.guildCount +
            ' / Ping: ' + data.ping + 'ms';

        document.getElementById('logs').textContent =
            Array.isArray(data.logs)
                ? data.logs.join('\n')
                : '';

        const select = document.getElementById('serverSelect');
        const previous = select.value;

        const keyword =
            document.getElementById('serverSearch')
                .value.toLowerCase();

        const guilds = Array.isArray(data.guilds)
            ? data.guilds
            : [];

        select.innerHTML =
            '<option value="">サーバーを選択</option>';

        document.getElementById('serverList').innerHTML = '';

        guilds.forEach(guild => {
            if (
                !(guild.name + ' ' + guild.id)
                    .toLowerCase().includes(keyword)
            ) return;

            const option = document.createElement('option');
            option.value = guild.id;
            option.textContent = guild.name;
            select.appendChild(option);

            const card = document.createElement('div');
            card.textContent =
                guild.name + ' / ' + guild.memberCount + '人';

            document.getElementById('serverList')
                .appendChild(card);
        });

        if (guilds.some(g => g.id === previous)) {
            select.value = previous;
        }

    } catch (error) {
        console.error('更新エラー:', error);
    }
}

document.getElementById('serverSearch')
    .addEventListener('input', updateStats);

document.getElementById('serverSelect')
    .addEventListener('change', updateStats);

updateStats();
setInterval(updateStats, 5000);
</script>

</body>
</html>
    `);
});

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
    res.status(200).send('AIしゅんとwebサーバーは稼働してます');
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
