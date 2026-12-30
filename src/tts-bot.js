'use strict';

/**
 * サンプル読み上げBot（discord.py）のコードと、トークン確認・招待リンク生成。
 *
 * - トークンはコードに直書きせず、環境変数 DISCORD_TOKEN で子プロセスへ渡す
 * - 作成前に形式チェック＋Discord API（/users/@me）で本物か確認するので、
 *   間違ったトークンやClient Secretを貼った場合は作成前に分かる
 * - 確認できたBotのIDから、必要な権限付きの招待リンクを生成する
 */

// 招待時に付ける権限: チャンネルを見る / メッセージを送信 / 埋め込みリンク /
// メッセージ履歴を読む / 接続 / 発言 / 音声検出を使用
const TTS_BOT_PERMISSIONS =
  1024 + 2048 + 16384 + 65536 + 1048576 + 2097152 + 33554432; // = 36785152

const TTS_BOT_REQUIREMENTS = [
  'discord.py[voice]>=2.7.0',
  'gTTS>=2.5.0',
  'aiohttp>=3.9.0',
  '',
].join('\n');

const TTS_BOT_MAIN = String.raw`# 読み上げBot（サンプル）
# トークンは環境変数 DISCORD_TOKEN で渡します（コードに直書きしないでください）。
# 使い方: ボイスチャンネルに入って !join → そのテキストチャンネルの
# メッセージを自動で読み上げます。!help でコマンド一覧。
import asyncio
import io
import json
import os
import re
import shutil

import aiohttp
import discord
from gtts import gTTS

TOKEN = os.getenv("DISCORD_TOKEN", "").strip()
VOICEVOX_URL = os.getenv("VOICEVOX_URL", "").strip().rstrip("/")
try:
    DEFAULT_SPEAKER = int(os.getenv("VOICEVOX_SPEAKER", "1") or "1")
except ValueError:
    DEFAULT_SPEAKER = 1
DEFAULT_ENGINE = os.getenv("TTS_ENGINE", "auto").strip().lower()
if DEFAULT_ENGINE not in ("auto", "gtts", "voicevox"):
    DEFAULT_ENGINE = "auto"
if DEFAULT_ENGINE == "auto":
    DEFAULT_ENGINE = "voicevox" if VOICEVOX_URL else "gtts"

SETTINGS_FILE = os.path.join(os.getcwd(), "tts_settings.json")
MAX_TEXT = 200
MAX_QUEUE = 20

intents = discord.Intents.default()
intents.guilds = True
intents.guild_messages = True
intents.message_content = True  # Developer PortalでMessage Content IntentをONに
intents.voice_states = True
client = discord.Client(intents=intents)

queues = {}        # guild_id -> asyncio.Queue
workers = {}       # guild_id -> asyncio.Task
read_channels = {} # guild_id -> 読み上げるテキストチャンネルID
leave_tasks = {}   # guild_id -> 誰もいなくなったときの自動退出タスク


def load_settings():
    try:
        with open(SETTINGS_FILE, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


settings_by_guild = load_settings()


def save_settings():
    try:
        with open(SETTINGS_FILE, "w", encoding="utf-8") as fh:
            json.dump(settings_by_guild, fh, ensure_ascii=False, indent=2)
    except Exception as exc:
        print("設定の保存に失敗しました:", exc)


def get_settings(guild_id):
    key = str(guild_id)
    current = settings_by_guild.get(key)
    if not isinstance(current, dict):
        current = {}
        settings_by_guild[key] = current
    current.setdefault("engine", DEFAULT_ENGINE)
    current.setdefault("speaker", DEFAULT_SPEAKER)
    current.setdefault("speed", 1.0)
    current.setdefault("auto_read", True)
    if not isinstance(current.get("dictionary"), dict):
        current["dictionary"] = {}
    return current


def clean_text(message, settings):
    text = message.content or ""
    for user in message.mentions:
        text = text.replace("<@" + str(user.id) + ">", user.display_name)
        text = text.replace("<@!" + str(user.id) + ">", user.display_name)
    for channel in message.channel_mentions:
        text = text.replace("<#" + str(channel.id) + ">", channel.name)
    for role in message.role_mentions:
        text = text.replace("<@&" + str(role.id) + ">", role.name)
    text = re.sub(r"https?://\S+", "URL省略", text)
    text = re.sub(r"<a?:([A-Za-z0-9_]+):\d+>", r"\1", text)
    fence = chr(96) * 3
    text = re.sub(fence + ".*?" + fence, "コード省略", text, flags=re.S)
    # 辞書は長い単語から置き換える（部分一致で壊れないように）
    dictionary = settings.get("dictionary") or {}
    for word in sorted(dictionary, key=len, reverse=True):
        if word:
            text = text.replace(word, str(dictionary[word]))
    text = re.sub(r"[*_~>|#]", "", text).replace(chr(96), "")
    text = re.sub(r"(.)\1{4,}", r"\1\1\1", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:MAX_TEXT]


async def synth_voicevox(text, settings):
    speaker = int(settings.get("speaker", DEFAULT_SPEAKER))
    speed = float(settings.get("speed", 1.0))
    timeout = aiohttp.ClientTimeout(total=30)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        async with session.post(
            VOICEVOX_URL + "/audio_query",
            params={"text": text, "speaker": speaker},
        ) as resp:
            resp.raise_for_status()
            query = await resp.json()
        query["speedScale"] = speed
        async with session.post(
            VOICEVOX_URL + "/synthesis",
            params={"speaker": speaker},
            json=query,
        ) as resp:
            resp.raise_for_status()
            return await resp.read()


def synth_gtts(text):
    buf = io.BytesIO()
    gTTS(text=text, lang="ja").write_to_fp(buf)
    return buf.getvalue()


async def synth(text, settings):
    """(音声データ, 実際に使ったエンジン) を返す。VOICEVOX失敗時はgTTSへ。"""
    engine = settings.get("engine", DEFAULT_ENGINE)
    if engine == "voicevox" and VOICEVOX_URL:
        try:
            return await synth_voicevox(text, settings), "voicevox"
        except Exception as exc:
            print("VOICEVOXエラー（gTTSに切り替えます）:", exc)
    elif engine == "voicevox" and not VOICEVOX_URL:
        print("VOICEVOX_URL未設定のためgTTSで読み上げます")
    return await asyncio.to_thread(synth_gtts, text), "gtts"


async def worker(guild_id):
    queue = queues.setdefault(guild_id, asyncio.Queue())
    while True:
        text = await queue.get()
        try:
            guild = client.get_guild(guild_id)
            voice = guild.voice_client if guild else None
            if not voice or not voice.is_connected():
                continue
            settings = get_settings(guild_id)
            audio, engine = await synth(text, settings)
            options = None
            if engine == "gtts":
                speed = float(settings.get("speed", 1.0))
                if abs(speed - 1.0) > 0.01:
                    options = "-filter:a atempo=" + str(speed)
            source = discord.FFmpegPCMAudio(io.BytesIO(audio), pipe=True, options=options)
            source = discord.PCMVolumeTransformer(source, volume=0.8)
            done = asyncio.Event()
            loop = asyncio.get_running_loop()

            def after(_err):
                loop.call_soon_threadsafe(done.set)

            voice.play(source, after=after)
            await done.wait()
        except Exception as exc:
            print("読み上げエラー:", exc)
        finally:
            queue.task_done()


def ensure_worker(guild_id):
    task = workers.get(guild_id)
    if not task or task.done():
        workers[guild_id] = asyncio.create_task(worker(guild_id))


async def enqueue(message, text):
    guild_id = message.guild.id
    queue = queues.setdefault(guild_id, asyncio.Queue())
    if queue.qsize() >= MAX_QUEUE:
        print("読み上げキューがいっぱいです:", guild_id)
        return False
    await queue.put(text)
    ensure_worker(guild_id)
    return True


def clear_queue(guild_id):
    queue = queues.get(guild_id)
    if not queue:
        return
    while not queue.empty():
        try:
            queue.get_nowait()
            queue.task_done()
        except asyncio.QueueEmpty:
            break


HELP_TEXT = (
    "🔊 読み上げBotの使い方\n"
    "ボイスチャンネルに入って !join すると、そのテキストチャンネルを読み上げます\n"
    "!join … 参加して読み上げ開始\n"
    "!leave … 退出\n"
    "!say 文章 … その文章だけ読み上げ\n"
    "!skip … 今の読み上げを飛ばす\n"
    "!stop … 読み上げと待ち行列を止める\n"
    "!auto on / off … 自動読み上げのON/OFF\n"
    "!voice … 今の声を表示\n"
    "!voice gtts / voicevox … 声の種類を切り替え\n"
    "!voice 番号 … VOICEVOXの話者IDを変更（例: !voice 3）\n"
    "!voice list … VOICEVOXの話者一覧（VOICEVOX接続時）\n"
    "!speed 1.2 … 読み上げ速度（0.5〜2.0）\n"
    "!dict add 単語 読み方 … 辞書に追加（例: !dict add 草 わら）\n"
    "!dict del 単語 … 辞書から削除\n"
    "!dict list … 辞書を表示\n"
    "!ping … 応答速度\n"
    "!help … この説明"
)


async def send_help(channel):
    await channel.send(HELP_TEXT)


async def handle_voice_command(message, args, settings):
    channel = message.channel
    if not args:
        engine = settings.get("engine", DEFAULT_ENGINE)
        await channel.send(
            "今の声: " + ("VOICEVOX（話者ID " + str(settings.get("speaker")) + "）"
                           if engine == "voicevox" else "gTTS（無料）")
            + " / 速度 " + str(settings.get("speed", 1.0))
            + "\n変更: !voice gtts / !voice voicevox / !voice 番号 / !speed 1.2"
        )
        return
    arg = args[0].lower()
    if arg in ("gtts", "google"):
        settings["engine"] = "gtts"
        save_settings()
        await channel.send("声を gTTS（無料）に切り替えました")
        return
    if arg in ("voicevox", "vv"):
        if not VOICEVOX_URL:
            await channel.send(
                "VOICEVOX_URLが未設定です。/runnerの環境変数にVOICEVOXエンジンのURLを"
                "設定して再起動するか、gTTSを使ってください"
            )
            return
        settings["engine"] = "voicevox"
        save_settings()
        await channel.send("声を VOICEVOX（話者ID " + str(settings.get("speaker")) + "）に切り替えました")
        return
    if arg in ("list", "一覧"):
        if not VOICEVOX_URL:
            await channel.send("VOICEVOX_URL未設定のため話者一覧は取得できません（gTTS使用中）")
            return
        try:
            timeout = aiohttp.ClientTimeout(total=15)
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.get(VOICEVOX_URL + "/speakers") as resp:
                    resp.raise_for_status()
                    speakers = await resp.json()
            lines = []
            for speaker in speakers[:30]:
                for style in (speaker.get("styles") or [])[:4]:
                    lines.append(str(style.get("id")) + ": " + str(speaker.get("name"))
                                 + "（" + str(style.get("name")) + "）")
            await channel.send("VOICEVOX話者一覧（!voice 番号 で変更）\n" + "\n".join(lines[:40]))
        except Exception as exc:
            await channel.send("話者一覧を取得できませんでした: " + str(exc))
        return
    if arg.isdigit():
        if not VOICEVOX_URL:
            await channel.send("話者IDの変更にはVOICEVOX_URLの設定が必要です（今はgTTS）")
            return
        settings["engine"] = "voicevox"
        settings["speaker"] = int(arg)
        save_settings()
        await channel.send("VOICEVOXの話者IDを " + arg + " に変更しました")
        return
    await channel.send("使い方: !voice / !voice gtts / !voice voicevox / !voice 番号 / !voice list")


async def handle_dict_command(message, args, settings):
    channel = message.channel
    dictionary = settings.setdefault("dictionary", {})
    if not args or args[0] in ("list", "一覧"):
        if not dictionary:
            await channel.send("辞書は空です。!dict add 単語 読み方 で追加できます")
            return
        lines = [word + " → " + str(reading) for word, reading in list(dictionary.items())[:50]]
        await channel.send("📖 読み上げ辞書\n" + "\n".join(lines))
        return
    action = args[0]
    if action in ("add", "追加") and len(args) >= 3:
        word = args[1]
        reading = " ".join(args[2:])
        dictionary[word] = reading
        save_settings()
        await channel.send("辞書に追加しました: " + word + " → " + reading)
        return
    if action in ("del", "delete", "削除") and len(args) >= 2:
        word = args[1]
        if word in dictionary:
            del dictionary[word]
            save_settings()
            await channel.send("辞書から削除しました: " + word)
        else:
            await channel.send("その単語は辞書にありません: " + word)
        return
    await channel.send("使い方: !dict add 単語 読み方 / !dict del 単語 / !dict list")


@client.event
async def on_ready():
    print("読み上げBot起動:", client.user, "（ID:", str(client.user.id) + "）")
    print("参加サーバー:", len(client.guilds), "件")
    print("TTS:", "VOICEVOX " + VOICEVOX_URL if DEFAULT_ENGINE == "voicevox" else "gTTS（無料）")
    if not shutil.which("ffmpeg"):
        print("警告: ffmpegが見つかりません。ボイス再生にはffmpegが必要です")
    print("ボイスチャンネルに入って !join してください（!help でコマンド一覧）")


@client.event
async def on_voice_state_update(member, before, after):
    guild = member.guild
    if member.id == client.user.id and after.channel is None:
        read_channels.pop(guild.id, None)
        clear_queue(guild.id)
        return
    voice = guild.voice_client
    if not voice or not voice.channel:
        return
    humans = [m for m in voice.channel.members if not m.bot]
    task = leave_tasks.get(guild.id)
    if humans:
        if task and not task.done():
            task.cancel()
        return
    if task and not task.done():
        return

    async def leave_later():
        try:
            await asyncio.sleep(30)
            current = guild.voice_client
            if current and current.channel:
                still = [m for m in current.channel.members if not m.bot]
                if not still:
                    read_channels.pop(guild.id, None)
                    clear_queue(guild.id)
                    await current.disconnect()
                    print("誰もいなくなったため退出しました:", guild.name)
        except asyncio.CancelledError:
            pass

    leave_tasks[guild.id] = asyncio.create_task(leave_later())


@client.event
async def on_message(message):
    if message.author.bot or not message.guild:
        return
    settings = get_settings(message.guild.id)
    content = (message.content or "").strip()
    normalized = content.replace("！", "!", 1) if content.startswith("！") else content

    if normalized.startswith("!"):
        parts = normalized[1:].split()
        if not parts:
            return
        command = parts[0].lower()
        args = parts[1:]
        channel = message.channel

        if command in ("join", "参加", "tts"):
            if not message.author.voice or not message.author.voice.channel:
                await channel.send("先にボイスチャンネルに入ってから !join してください")
                return
            if not shutil.which("ffmpeg"):
                await channel.send("ffmpegが無いためボイス再生できません。サーバー環境にffmpegが必要です")
                return
            voice_channel = message.author.voice.channel
            perms = voice_channel.permissions_for(message.guild.me)
            if not perms.connect or not perms.speak:
                await channel.send(
                    "ボイスチャンネルの「接続」「発言」権限がありません。"
                    "招待リンクから権限付きで入れ直すか、チャンネル権限を確認してください"
                )
                return
            try:
                if message.guild.voice_client:
                    await message.guild.voice_client.move_to(voice_channel)
                else:
                    await voice_channel.connect()
            except Exception as exc:
                await channel.send("ボイスチャンネルに入れませんでした: " + str(exc))
                return
            read_channels[message.guild.id] = channel.id
            settings["auto_read"] = True
            save_settings()
            ensure_worker(message.guild.id)
            await channel.send("🔊 読み上げを開始します（!leave で退出 / !help でコマンド一覧）")
            return

        if command in ("leave", "退出", "bye"):
            clear_queue(message.guild.id)
            if message.guild.voice_client:
                await message.guild.voice_client.disconnect()
            read_channels.pop(message.guild.id, None)
            await channel.send("退出しました")
            return

        if command in ("help", "ヘルプ"):
            await send_help(channel)
            return

        if command == "ping":
            await channel.send("🏓 " + str(round(client.latency * 1000)) + "ms")
            return

        if command in ("skip", "スキップ"):
            voice = message.guild.voice_client
            if voice and voice.is_playing():
                voice.stop()
                await channel.send("スキップしました")
            else:
                await channel.send("今は読み上げていません")
            return

        if command in ("stop", "停止"):
            clear_queue(message.guild.id)
            voice = message.guild.voice_client
            if voice and voice.is_playing():
                voice.stop()
            await channel.send("読み上げを止めました")
            return

        if command in ("say", "読んで"):
            if not message.guild.voice_client:
                await channel.send("先にボイスチャンネルで !join してください")
                return
            text = clean_text(message, settings)
            # "!say " の分を取り除く
            text = re.sub(r"^!?\S+\s*", "", text, count=1) if text else ""
            if text:
                await enqueue(message, text)
            return

        if command in ("auto", "自動"):
            if args and args[0].lower() in ("on", "オン", "true"):
                settings["auto_read"] = True
            elif args and args[0].lower() in ("off", "オフ", "false"):
                settings["auto_read"] = False
            else:
                await channel.send("自動読み上げ: " + ("ON" if settings.get("auto_read") else "OFF")
                                   + "（!auto on / !auto off）")
                return
            save_settings()
            await channel.send("自動読み上げを" + ("ON" if settings["auto_read"] else "OFF") + "にしました")
            return

        if command in ("voice", "声"):
            await handle_voice_command(message, args, settings)
            return

        if command in ("speed", "速度"):
            if not args:
                await channel.send("今の速度: " + str(settings.get("speed", 1.0)) + "（!speed 1.2 で変更）")
                return
            try:
                speed = float(args[0])
            except ValueError:
                await channel.send("速度は数字で指定してください（例: !speed 1.2）")
                return
            if speed < 0.5 or speed > 2.0:
                await channel.send("速度は0.5〜2.0で指定してください")
                return
            settings["speed"] = speed
            save_settings()
            await channel.send("読み上げ速度を " + str(speed) + " に変更しました")
            return

        if command in ("dict", "辞書"):
            await handle_dict_command(message, args, settings)
            return

        return  # 知らないコマンドは読み上げない

    # 自動読み上げ（!joinしたテキストチャンネルのみ）
    if not settings.get("auto_read", True):
        return
    if read_channels.get(message.guild.id) != message.channel.id:
        return
    if not message.guild.voice_client:
        return
    text = clean_text(message, settings)
    if text:
        await enqueue(message, text)


if not TOKEN:
    raise SystemExit("DISCORD_TOKEN が未設定です。/runner の環境変数入力欄で設定してください")

try:
    client.run(TOKEN)
except discord.LoginFailure:
    print("ログイン失敗: トークンが間違っているか、リセット済みです。")
    print("Developer Portal → Bot → Reset Token で新しいトークンをコピーして、")
    print("/runner の環境変数 DISCORD_TOKEN を更新してください（Client Secretではありません）。")
    raise SystemExit(1)
except discord.PrivilegedIntentsRequired:
    print("Intent不足: Developer Portal → Bot → Privileged Gateway Intents で")
    print("「Message Content Intent」をONにして保存し、再起動してください。")
    raise SystemExit(1)
except discord.HTTPException as exc:
    print("Discord接続エラー:", exc)
    raise SystemExit(1)
`;

/**
 * トークンの形式チェック（作成前）。
 * 通れば {ok:true, token, botId}、駄目なら分かりやすい {ok:false, error}。
 * トークン自体はエラー文に含めない。
 */
function validateDiscordBotToken(input) {
  let token = String(input || '').trim();
  // 貼り付けで混ざりやすい引用符と「Bot 」接頭辞を取り除く
  token = token.replace(/^["']|["']$/g, '').trim();
  if (/^Bot\s+/i.test(token)) token = token.replace(/^Bot\s+/i, '').trim();

  if (!token) {
    return { ok: false, error: 'Botトークンを貼ってください（Developer Portal → Bot → Reset Token でコピーできます）' };
  }
  if (/\s/.test(token)) {
    return { ok: false, error: 'トークンに空白や改行が混ざっています。トークンだけを1行で貼ってください' };
  }
  if (/^mfa\./i.test(token)) {
    return {
      ok: false,
      error: 'それはユーザートークンの形式です。Botトークン（Developer Portal → Bot → Reset Token）を使ってください',
    };
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) {
    return {
      ok: false,
      error: 'Botトークンの形式ではありません（「.」で3つに分かれた文字列です）。'
        + 'Application IDやClient Secretではなく、Botタブのトークンを貼ってください',
    };
  }
  const [first, second, third] = parts;
  if (first.length < 20 || first.length > 32 || second.length < 5 || second.length > 10
    || third.length < 20 || third.length > 80 || token.length > 120) {
    return {
      ok: false,
      error: 'Botトークンの長さが合いません。コピーが途中で切れていないか確認してください'
        + '（Developer Portal → Bot → Reset Token で取り直せます）',
    };
  }
  let botId = null;
  try {
    const decoded = Buffer.from(
      first.replace(/-/g, '+').replace(/_/g, '/'),
      'base64',
    ).toString('utf8');
    if (/^\d{17,20}$/.test(decoded)) botId = decoded;
  } catch { /* 下でエラーにする */ }
  if (!botId) {
    return {
      ok: false,
      error: 'Botトークンの形式ではありません（先頭部分がBotのIDになっていません）。'
        + 'Botタブのトークンをそのまま貼ってください',
    };
  }
  return { ok: true, token, botId };
}

function buildTtsInviteUrl(botId) {
  return 'https://discord.com/oauth2/authorize?client_id='
    + encodeURIComponent(String(botId))
    + '&permissions=' + TTS_BOT_PERMISSIONS
    + '&integration_type=0&scope=bot';
}

/**
 * Discord APIでトークンが本物か確認する（作成前チェック）。
 * 成功: {ok:true, botId, username} / 失敗: {ok:false, error}
 * トークンはログにもエラー文にも出さない。
 */
async function verifyDiscordBotToken(token, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'この環境ではトークン確認ができませんでした。時間をおいてもう一度お試しください' };
  }
  let response;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs || 8000);
    try {
      response = await fetchImpl('https://discord.com/api/v10/users/@me', {
        method: 'GET',
        headers: {
          Authorization: `Bot ${token}`,
          'User-Agent': 'discord-auth-bot (tts-bot token check)',
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return {
      ok: false,
      error: 'Discordへ接続してトークンを確認できませんでした。時間をおいてもう一度押してください',
    };
  }
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      error: 'トークンが間違っているか、リセット済みで無効です。'
        + 'Developer Portal → Bot → Reset Token で新しいトークンをコピーして貼り直してください',
    };
  }
  if (response.status === 429) {
    return { ok: false, error: 'Discord側で一時的に制限されています。少し待ってからもう一度押してください' };
  }
  if (!response.ok) {
    return {
      ok: false,
      error: `トークン確認でDiscordがエラーを返しました（HTTP ${response.status}）。時間をおいてもう一度お試しください`,
    };
  }
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  if (!data || !data.id) {
    return { ok: false, error: 'トークン確認の応答が正しくありませんでした。もう一度お試しください' };
  }
  if (!data.bot) {
    return {
      ok: false,
      error: 'それはBotではなくユーザーのアカウントです。Botトークン（Developer Portal → Bot）を使ってください',
    };
  }
  return {
    ok: true,
    botId: String(data.id),
    username: String(data.username || '読み上げBot'),
  };
}

module.exports = {
  TTS_BOT_MAIN,
  TTS_BOT_REQUIREMENTS,
  TTS_BOT_PERMISSIONS,
  validateDiscordBotToken,
  verifyDiscordBotToken,
  buildTtsInviteUrl,
};
