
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
const messages = require('./messages');

const app = express();
const port = process.env.PORT || 3000;

app.use(express.urlencoded({ extended: true }));

// ==============================
// 環境変数
// ==============================

const ADMIN_PIN = process.env.ADMIN_PIN;

if (!ADMIN_PIN) {
    console.error('ADMIN_PIN が設定されていません。');
}

// ==============================
// Bot状態管理
// ==============================

let client = null;
let botState = 'stopped';
let botLastError = '';
let loginPromise = null;
let stopRequested = false;

// ==============================
// 統計
// ==============================

const stats = {
    totalSentMessages: 0,
    totalReceivedMessages: 0,
    totalCommandsExecuted: 0,
    totalAuthCount: 0,
    startTime: Date.now()
};

const channelSettings = new Map();

let currentActivityText = 'みんなとおしゃべり中☆';
let currentOnlineStatus = 'online';
let currentActivityType = ActivityType.Playing;

// ==============================
// ログ管理
// ==============================

const consoleLogs = [];

const originalLog = console.log;
const originalError = console.error;

function captureLog(type, args) {
    const time = new Date().toLocaleTimeString('ja-JP');

    const text = args.map(arg =>
        typeof arg === 'object'
            ? JSON.stringify(arg)
            : String(arg)
    ).join(' ');

    consoleLogs.unshift(`[${time}] [${type}] ${text}`);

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

// ==============================
// スラッシュコマンド
// ==============================

const commands = [
    new SlashCommandBuilder()
        .setName('ここで話さない')
        .setDescription('このチャンネルの自動返信を停止'),

    new SlashCommandBuilder()
        .setName('ここで話す')
        .setDescription('このチャンネルで自動返信')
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
                .setDescription('1〜100')
                .setMinValue(1)
                .setMaxValue(100)
                .setRequired(true)
        ),

    new SlashCommandBuilder()
        .setName('今どんなかんじ')
        .setDescription('Botの状態を確認'),

    new SlashCommandBuilder()
        .setName('ステータス')
        .setDescription('Botのステータスを変更')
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
                    { name: '参戦中', value: 'Competing' },
                    { name: 'カスタム', value: 'Custom' }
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

// ==============================
// Discordクライアント生成
// ==============================

function createClient() {
    const bot = new Client({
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

    bot.once('ready', async () => {
        if (stopRequested) {
            await bot.destroy();
            botState = 'stopped';
            return;
        }

        botState = 'running';
        botLastError = '';

        console.log(`${bot.user.tag} がログインしました！`);

        bot.user.setPresence({
            activities: [{
                name: currentActivityText,
                type: currentActivityType
            }],
            status: currentOnlineStatus
        });

        const rest = new REST({ version: '10' })
            .setToken(process.env.DISCORD_TOKEN);

        try {
            await rest.put(
                Routes.applicationCommands(bot.user.id),
                { body: commands }
            );

            console.log('スラッシュコマンド登録完了！');

        } catch (error) {
            console.error('コマンド登録エラー:', error);
        }
    });

    bot.on('guildCreate', guild => {
        stats.totalAuthCount++;
        console.log(`新しいサーバーに導入: ${guild.name}`);
    });

    // ==============================
    // コマンド処理
    // ==============================

    bot.on('interactionCreate', async interaction => {
        if (
            !interaction.isChatInputCommand() ||
            !bot.isReady() ||
            stopRequested
        ) return;

        try {
            stats.totalCommandsExecuted++;

            const { commandName, channelId } = interaction;

            if (commandName === 'ここで話さない') {
                channelSettings.delete(channelId);

                await interaction.reply(
                    '了解！このチャンネルの自動返信を停止するね！'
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
                    `自動返信を設定したよ！\n` +
                    `チャンネル: <#${target.id}>\n` +
                    `メンションなし: ${enabled ? 'ON' : 'OFF'}\n` +
                    `確率: ${probability}%`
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
                const uptime = Math.floor(
                    (Date.now() - stats.startTime) / 1000
                );

                const hours = Math.floor(uptime / 3600);
                const minutes = Math.floor((uptime % 3600) / 60);

                const guildCount = bot.guilds.cache.size;

                const userCount = bot.guilds.cache.reduce(
                    (total, guild) => total + guild.memberCount,
                    0
                );

                const embed = new EmbedBuilder()
                    .setColor(0x00FF7F)
                    .setTitle('📊 AIしゅんのステータス')
                    .addFields(
                        {
                            name: 'Ping',
                            value: `${bot.ws.ping}ms`,
                            inline: true
                        },
                        {
                            name: '稼働時間',
                            value: `${hours}時間 ${minutes}分`,
                            inline: true
                        },
                        {
                            name: 'サーバー数',
                            value: `${guildCount}`,
                            inline: true
                        },
                        {
                            name: 'ユーザー数',
                            value: `${userCount}`,
                            inline: true
                        },
                        {
                            name: '総送信数',
                            value: `${stats.totalSentMessages}`,
                            inline: true
                        },
                        {
                            name: 'モード',
                            value: 'ランダムセリフ返信',
                            inline: true
                        }
                    );

                await interaction.reply({ embeds: [embed] });
            }

            else if (commandName === 'ステータス') {
                const text = interaction.options.getString('内容');

                const type = interaction.options.getString('種類') || 'Playing';

                const online = interaction.options.getString('オンライン状態');

                const typeMap = {
                    Playing: ActivityType.Playing,
                    Watching: ActivityType.Watching,
                    Listening: ActivityType.Listening,
                    Competing: ActivityType.Competing,
                    Custom: ActivityType.Custom
                };

                currentActivityText = text;
                currentActivityType = typeMap[type];

                if (online) {
                    currentOnlineStatus = online;
                }

                bot.user.setPresence({
                    activities: [{
                        name: text,
                        type: currentActivityType
                    }],
                    status: currentOnlineStatus
                });

                await interaction.reply(
                    `ステータスを「${text}」に変更したよ！`
                );
            }

        } catch (error) {
            console.error('コマンド処理エラー:', error);

            if (!interaction.replied && !interaction.deferred) {
                await interaction.reply({
                    content: 'コマンド処理中にエラーが発生したよ。',
                    ephemeral: true
                }).catch(() => {});
            }
        }
    });

    // ==============================
    // ランダム返信
    // ==============================

    bot.on('messageCreate', async message => {
        if (
            !bot.isReady() ||
            stopRequested ||
            message.author.bot ||
            !message.guild
        ) return;

        stats.totalReceivedMessages++;

        try {
            const mentioned = message.mentions.has(bot.user);

            let replyToBot = false;

            if (message.reference?.messageId) {
                try {
                    const replied = await message.channel.messages.fetch(
                        message.reference.messageId
                    );

                    replyToBot = replied.author.id === bot.user.id;

                } catch (error) {}
            }

            const setting = channelSettings.get(message.channel.id);

            let shouldReply = false;

            if (mentioned || replyToBot) {
                shouldReply = true;
            } else if (setting?.enabled) {
                shouldReply =
                    Math.random() * 100 < setting.probability;
            }

            if (!shouldReply) return;

            if (!Array.isArray(messages) || messages.length === 0) {
                console.error('messages.js にセリフがありません。');
                return;
            }

            await message.channel.sendTyping();

            const randomMessage =
                messages[Math.floor(Math.random() * messages.length)];

            if (
                typeof randomMessage !== 'string' ||
                !randomMessage.trim()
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

            await message.reply(`${greeting} ${randomMessage}`);

            stats.totalSentMessages++;

        } catch (error) {
            console.error('自動返信エラー:', error);
        }
    });

    bot.on('error', error => {
        botLastError = error.message || String(error);
        console.error('Discordエラー:', botLastError);
    });

    bot.on('shardDisconnect', () => {
        if (!stopRequested) {
            botState = 'disconnected';
            console.log('Discordとの接続が切断されました。');
        }
    });

    return bot;
}

// ==============================
// Bot起動処理
// ==============================

async function startBot() {
    if (!process.env.DISCORD_TOKEN) {
        throw new Error('DISCORD_TOKEN が設定されていません。');
    }

    if (client?.isReady()) {
        botState = 'running';
        return;
    }

    if (loginPromise) {
        return loginPromise;
    }

    stopRequested = false;
    botState = 'starting';
    botLastError = '';

    const bot = createClient();
    client = bot;

    const currentLogin = bot.login(process.env.DISCORD_TOKEN);

    loginPromise = currentLogin;

    try {
        await currentLogin;

        if (stopRequested || client !== bot) {
            await bot.destroy();
            return;
        }

        botState = bot.isReady() ? 'running' : 'starting';

        console.log('Botログイン処理完了！');

    } catch (error) {
        botState = 'stopped';
        botLastError = error.message || String(error);

        console.error('Bot起動エラー:', botLastError);

        if (client === bot) {
            client = null;
        }

        throw error;

    } finally {
        if (loginPromise === currentLogin) {
            loginPromise = null;
        }
    }
}

// ==============================
// Bot停止処理
// ==============================

async function stopBot() {
    stopRequested = true;
    botState = 'stopping';

    const bot = client;
    const pendingLogin = loginPromise;

    try {
        if (bot) {
            await bot.destroy();
        }

        if (pendingLogin) {
            await Promise.race([
                pendingLogin.catch(() => {}),
                new Promise(resolve => setTimeout(resolve, 5000))
            ]);
        }

        // ログイン完了後に再接続してしまうケースを防止
        if (client === bot && bot) {
            await bot.destroy();
            client = null;
        }

        loginPromise = null;
        botState = 'stopped';
        botLastError = '';

        console.log(
            'Bot停止完了！Web管理パネルは稼働中です。'
        );

    } catch (error) {
        botState = 'stopped';
        botLastError = error.message || String(error);

        console.error('Bot停止エラー:', botLastError);

        throw error;
    }
}

// ==============================
// Web管理パネル
// ==============================

app.get('/ping', (req, res) => {
    res.status(200).send('OK');
});

// ==============================
// 統計API
// ==============================

app.get('/api/stats', (req, res) => {
    if (!ADMIN_PIN || req.query.pin !== ADMIN_PIN) {
        return res.status(401).json({
            error: 'Unauthorized'
        });
    }

    const memory = process.memoryUsage();

    const uptime = Math.floor(
        (Date.now() - stats.startTime) / 1000
    );

    const guildCount = client?.isReady()
        ? client.guilds.cache.size
        : 0;

    const userCount = client?.isReady()
        ? client.guilds.cache.reduce(
            (total, guild) => total + guild.memberCount,
            0
        )
        : 0;

    const statusMap = {
        online: '🟢 オンライン',
        idle: '🌙 退席中',
        dnd: '⛔ 取り込み中',
        invisible: '⚫ オフライン表示'
    };

    res.json({
        botState,
        discordConnected: Boolean(client?.isReady()),
        botLastError,

        onlineStatusLabel:
            statusMap[currentOnlineStatus],

        activityText: currentActivityText,

        ping: client?.isReady()
            ? client.ws.ping
            : 0,

        uptimeText:
            `${Math.floor(uptime / 86400)}日 ` +
            `${Math.floor((uptime % 86400) / 3600)}時間 ` +
            `${Math.floor((uptime % 3600) / 60)}分`,

        totalSentMessages: stats.totalSentMessages,
        totalReceivedMessages: stats.totalReceivedMessages,
        totalCommandsExecuted: stats.totalCommandsExecuted,
        totalAuthCount: stats.totalAuthCount,

        commandCount: commands.length,
        guildCount,
        userCount,

        rssMB: (memory.rss / 1024 / 1024).toFixed(2),

        activeChannelsCount: channelSettings.size,

        logs: consoleLogs.slice(0, 30).join('\n')
    });
});

// ==============================
// ログイン画面
// ==============================

app.get('/', (req, res) => {
    res.send(`
    <!DOCTYPE html>
    <html lang="ja">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>AIしゅん 管理パネル</title>

        <style>
            body {
                background: #1e1e1e;
                color: white;
                font-family: sans-serif;
                display: flex;
                justify-content: center;
                align-items: center;
                height: 100vh;
                margin: 0;
            }

            .box {
                background: #2c2f33;
                padding: 30px;
                border-radius: 15px;
                text-align: center;
                width: 300px;
            }

            input {
                padding: 12px;
                width: 85%;
                margin: 15px 0;
                border-radius: 6px;
                border: none;
            }

            button {
                padding: 12px;
                width: 95%;
                background: #00ff7f;
                border: none;
                border-radius: 6px;
                font-weight: bold;
                cursor: pointer;
            }
        </style>
    </head>

    <body>
        <div class="box">
            <h2>🤖 AIしゅん</h2>
            <h3>管理パネルログイン</h3>

            <form action="/admin" method="POST">
                <input
                    type="password"
                    name="pin"
                    placeholder="管理PIN"
                    required
                >

                <button type="submit">ログイン</button>
            </form>
        </div>
    </body>
    </html>
    `);
});

// ==============================
// 管理パネル
// ==============================

app.post('/admin', async (req, res) => {
    const { pin, action, newActivity, newOnlineStatus } = req.body;

    if (!ADMIN_PIN || pin !== ADMIN_PIN) {
        return res.status(401).send('PINが違います。');
    }

    try {
        if (action === 'bot-start') {
            await startBot();
        }

        if (action === 'bot-stop') {
            await stopBot();
        }

        if (newActivity?.trim()) {
            currentActivityText = newActivity.trim();
        }

        if (
            ['online', 'idle', 'dnd'].includes(newOnlineStatus)
        ) {
            currentOnlineStatus = newOnlineStatus;
        }

        if (client?.isReady()) {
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
        console.error('管理パネル処理エラー:', botLastError);
    }

    res.redirect('/admin?pin=' + encodeURIComponent(ADMIN_PIN));
});

// ==============================
// 管理画面表示
// ==============================

app.get('/admin', (req, res) => {
    if (!ADMIN_PIN || req.query.pin !== ADMIN_PIN) {
        return res.redirect('/');
    }

    res.send(`
    <!DOCTYPE html>
    <html lang="ja">

    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">

        <title>AIしゅん 管理パネル</title>

        <style>
            body {
                background: #161821;
                color: white;
                font-family: Arial, sans-serif;
                padding: 20px;
                max-width: 850px;
                margin: auto;
            }

            h1 {
                color: #00ff9d;
            }

            .card {
                background: #252a38;
                padding: 20px;
                margin-bottom: 20px;
                border-radius: 12px;
            }

            h3 {
                color: #00ff9d;
            }

            .grid {
                display: grid;
                grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
                gap: 10px;
            }

            .stat {
                background: #161821;
                padding: 15px;
                border-radius: 8px;
            }

            .stat strong {
                display: block;
                color: #aaa;
                margin-bottom: 8px;
            }

            button {
                padding: 12px;
                border: none;
                border-radius: 7px;
                cursor: pointer;
                font-weight: bold;
                width: 100%;
            }

            .start {
                background: #00e676;
                color: black;
            }

            .stop {
                background: #ff4444;
                color: white;
            }

            .blue {
                background: #5865f2;
                color: white;
            }

            .yellow {
                background: #ffd740;
                color: black;
            }

            .btns {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: 10px;
                margin-top: 15px;
            }

            input {
                padding: 12px;
                border: none;
                border-radius: 6px;
                width: 90%;
                margin: 5px 0;
            }

            .logs {
                background: black;
                color: #00ff7f;
                padding: 12px;
                height: 180px;
                overflow-y: auto;
                white-space: pre-wrap;
                font-size: 12px;
            }

            .error {
                color: #ff7777;
                white-space: pre-wrap;
            }
        </style>
    </head>

    <body>

        <h1>🤖 AIしゅん 管理パネル</h1>

        <div class="card">
            <h3>🤖 Bot起動・停止管理</h3>

            <div class="grid">
                <div class="stat">
                    <strong>Bot状態</strong>
                    <span id="botState">確認中...</span>
                </div>

                <div class="stat">
                    <strong>Discord接続</strong>
                    <span id="discordConnected">確認中...</span>
                </div>
            </div>

            <div class="btns">

                <form action="/admin" method="POST">
                    <input type="hidden" name="pin" value="${escapeHtml(ADMIN_PIN)}">
                    <input type="hidden" name="action" value="bot-start">

                    <button class="start">
                        ▶ Bot起動
                    </button>
                </form>

                <form action="/admin" method="POST">
                    <input type="hidden" name="pin" value="${escapeHtml(ADMIN_PIN)}">
                    <input type="hidden" name="action" value="bot-stop">

                    <button class="stop">
                        ■ Bot停止
                    </button>
                </form>

            </div>

            <p id="botLastError" class="error"></p>

            <small>
                Botを停止してもWeb管理パネルは停止しません。
            </small>
        </div>

        <div class="card">
            <h3>📊 基本ステータス</h3>

            <div class="grid">

                <div class="stat">
                    <strong>オンライン状態</strong>
                    <span id="onlineStatusLabel">-</span>
                </div>

                <div class="stat">
                    <strong>表示ステータス</strong>
                    <span id="activityText">-</span>
                </div>

                <div class="stat">
                    <strong>Ping</strong>
                    <span id="ping">0</span> ms
                </div>

                <div class="stat">
                    <strong>稼働時間</strong>
                    <span id="uptimeText">-</span>
                </div>

                <div class="stat">
                    <strong>サーバー数</strong>
                    <span id="guildCount">0</span>
                </div>

                <div class="stat">
                    <strong>ユーザー数</strong>
                    <span id="userCount">0</span>
                </div>

                <div class="stat">
                    <strong>送信メッセージ</strong>
                    <span id="totalSentMessages">0</span>
                </div>

                <div class="stat">
                    <strong>受信メッセージ</strong>
                    <span id="totalReceivedMessages">0</span>
                </div>

                <div class="stat">
                    <strong>コマンド実行数</strong>
                    <span id="totalCommandsExecuted">0</span>
                </div>

                <div class="stat">
                    <strong>メモリ使用量</strong>
                    <span id="rssMB">0</span> MB
                </div>

            </div>
        </div>

        <div class="card">
            <h3>💻 リアルタイムログ</h3>
            <div id="logs" class="logs">読み込み中...</div>
        </div>

        <div class="card">
            <h3>🎮 ステータス変更</h3>

            <form action="/admin" method="POST">
                <input type="hidden" name="pin" value="${escapeHtml(ADMIN_PIN)}">

                <input
                    type="text"
                    name="newActivity"
                    placeholder="新しいステータス"
                    required
                >

                <button class="blue">ステータス変更</button>
            </form>

            <div class="btns">

                ${['online', 'idle', 'dnd'].map((status, i) => `
                    <form action="/admin" method="POST">
                        <input type="hidden" name="pin" value="${escapeHtml(ADMIN_PIN)}">
                        <input type="hidden" name="newOnlineStatus" value="${status}">

                        <button class="${['start', 'yellow', 'stop'][i]}">
                            ${['🟢 オンライン', '🌙 退席中', '⛔ 取り込み中'][i]}
                        </button>
                    </form>
                `).join('')}

            </div>
        </div>

        <p>
            <a href="/" style="color:#aaa;">ログアウト</a>
        </p>

        <script>
            async function updateStats() {
                try {
                    const response = await fetch(
                        '/api/stats?pin=${encodeURIComponent(ADMIN_PIN)}'
                    );

                    if (!response.ok) return;

                    const data = await response.json();

                    for (const key in data) {
                        const element = document.getElementById(key);

                        if (
                            element &&
                            key !== 'logs' &&
                            key !== 'discordConnected' &&
                            key !== 'botState' &&
                            key !== 'botLastError'
                        ) {
                            element.textContent = data[key];
                        }
                    }

                    document.getElementById('botState').textContent =
                        data.botState === 'running'
                            ? '🟢 起動中'
                            : data.botState === 'starting'
                                ? '🟡 起動中...'
                                : data.botState === 'stopping'
                                    ? '🟠 停止処理中'
                                    : '⚫ 停止中';

                    document.getElementById('discordConnected').textContent =
                        data.discordConnected
                            ? '🟢 接続中'
                            : '⚫ 未接続';

                    document.getElementById('botLastError').textContent =
                        data.botLastError || '';

                    document.getElementById('logs').textContent =
                        data.logs || 'ログなし';

                } catch (error) {
                    console.error(error);
                }
            }

            updateStats();
            setInterval(updateStats, 2000);
        </script>

    </body>
    </html>
    `);
});

// ==============================
// HTMLエスケープ
// ==============================

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, char => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[char]);
}

// ==============================
// Webサーバー起動
// ==============================

app.listen(port, () => {
    console.log(`Web管理パネル起動: ${port}`);
});

// ==============================
// 初回Bot起動
// ==============================

startBot().catch(error => {
    console.error('初回Bot起動エラー:', error);
});
