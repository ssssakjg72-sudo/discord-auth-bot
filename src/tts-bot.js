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
  'discord.py[voice]>=2.7.1,<2.8',
  // DAVE（ボイスE2EE）は必須。ただし davey 0.2系は discord.py 2.7.1 と
  // 組み合わせるとDAVEの鍵遷移が完了せず、発言マークは出るのに
  // クライアントが復号できず無音になるため、動作確認済みの0.1系に固定する
  'davey>=0.1.6,<0.2',
  'PyNaCl>=1.5.0,<1.6',
  // システムにffmpegが無い環境でも再生できるよう、ffmpegバイナリ同梱版も入れる
  // （新しい版はバイナリが巨大でインストール上限200MBを超えるため0.5系に固定）
  'imageio-ffmpeg>=0.5.1,<0.6',
  'gTTS>=2.5.0',
  'aiohttp>=3.9.0,<4',
  '',
].join('\n');

const TTS_BOT_MAIN = String.raw`# 読み上げBot（サンプル） v1.25.0
# トークンは環境変数 DISCORD_TOKEN で渡します（コードに直書きしないでください）。
# 使い方: ボイスチャンネルに入って /join → そのテキストチャンネルの
# メッセージを自動で読み上げます。/help でコマンド一覧（!join等の旧コマンドも使えます）。
# 稼働状態はBotのステータス表示と、/runner一覧の読み上げBotパネルで確認できます。
import asyncio
import io
import json
import math
import os
import re
import shutil
import struct
import time
import wave

import aiohttp
import discord
from discord import app_commands
from gtts import gTTS

TTS_BOT_VERSION = "1.25.0"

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
tree = app_commands.CommandTree(client)

queues = {}        # guild_id -> asyncio.Queue
workers = {}       # guild_id -> asyncio.Task
read_channels = {} # guild_id -> 読み上げるテキストチャンネルID
leave_tasks = {}   # guild_id -> 誰もいなくなったときの自動退出タスク
speaking = {}      # guild_id -> 今読み上げている文章（読み上げ中だけ）
started_at = time.time()
slash_synced_guilds = set()  # スラッシュコマンド登録済みサーバーID
heartbeat_task = None
last_error_notice = {}  # guild_id -> 最後にエラー通知した時刻（連投防止）

# --- 音声まわりの診断（/joinできても音が出ない問題の切り分け用） ---
# ffmpeg: システム版が無ければ imageio-ffmpeg 同梱バイナリを使う。
# Opus: libopusが無い環境では discord.py のPCM再生が失敗するため、
#       ffmpeg側でOpusへ変換して送る再生方式へ切り替える。
audio_stats = {
    "synthOk": 0, "synthFail": 0, "playOk": 0, "playFail": 0,
    "lastEngine": "", "lastAudioBytes": 0, "lastError": "",
    "lastFormat": "", "lastDurationSec": None,
    "lastPackets": 0, "lastPlayBytes": 0, "lastMode": "",
    "lastVolume": None, "lastPlaySec": None,
}


def _version_tuple(text):
    parts = []
    for chunk in str(text or "").split("."):
        digits = ""
        for ch in chunk:
            if ch.isdigit():
                digits += ch
            else:
                break
        parts.append(int(digits) if digits else 0)
    return tuple(parts)


# --- ライブラリのバージョン（無音問題の切り分け用にログ・状態へ出す） ---
# DAVE（ボイスE2EE）は必須だが、davey 0.2系＋discord.py 2.7.1 では
# DAVEの鍵遷移が完了せず、発言マークは出るのに復号できず無音になる。
# requirements.txt で davey>=0.1.6,<0.2 に固定し、ここでも検出して警告する。
try:
    import davey as _davey_module
    DAVEY_VERSION = str(getattr(_davey_module, "__version__", "") or "")
    DAVEY_PROTOCOL = getattr(_davey_module, "DAVE_PROTOCOL_VERSION", None)
except Exception:
    DAVEY_VERSION = ""
    DAVEY_PROTOCOL = None
DAVEY_SILENT_BUG = bool(DAVEY_VERSION) and _version_tuple(DAVEY_VERSION) >= (0, 2)
DISCORD_PY_VERSION = str(getattr(discord, "__version__", "") or "")
AIOHTTP_VERSION = str(getattr(aiohttp, "__version__", "") or "")


def resolve_ffmpeg():
    found = shutil.which("ffmpeg")
    if found:
        return found, "system"
    try:
        import imageio_ffmpeg
        bundled = imageio_ffmpeg.get_ffmpeg_exe()
        if bundled and os.path.isfile(bundled):
            if not os.access(bundled, os.X_OK):
                try:
                    os.chmod(bundled, 0o755)
                except Exception:
                    pass
            if os.access(bundled, os.X_OK):
                return bundled, "imageio-ffmpeg"
    except Exception as exc:
        print("imageio-ffmpegの取得に失敗しました:", exc, flush=True)
    return None, "none"


FFMPEG_PATH, FFMPEG_SOURCE = resolve_ffmpeg()


def ensure_opus():
    try:
        if discord.opus.is_loaded():
            return True
    except Exception:
        return False
    for name in ("opus", "libopus.so.0", "libopus.so", "libopus-0.dll", "libopus.dylib"):
        try:
            discord.opus.load_opus(name)
            if discord.opus.is_loaded():
                return True
        except Exception:
            continue
    return False


OPUS_LOADED = ensure_opus()
try:
    import nacl  # ボイス暗号化に必須。discord.py[voice]で入る
    NACL_AVAILABLE = True
    NACL_VERSION = str(getattr(nacl, "__version__", "") or "")
except Exception:
    NACL_AVAILABLE = False
    NACL_VERSION = ""


def davey_text():
    if not DAVEY_VERSION:
        return "❌ daveyなし（DAVE/E2EE不可。再作成して依存を入れ直してください）"
    if DAVEY_SILENT_BUG:
        return ("❌ davey " + DAVEY_VERSION + "（無音になる組み合わせ。"
                "/runnerで同じトークンを押して再作成し、davey 0.1系へ入れ直してください）")
    return "✅ davey " + DAVEY_VERSION + "（DAVE/E2EE対応）"


def versions_text():
    return ("discord.py " + (DISCORD_PY_VERSION or "?")
            + " ／ davey " + (DAVEY_VERSION or "なし")
            + " ／ PyNaCl " + (NACL_VERSION or "なし")
            + " ／ aiohttp " + (AIOHTTP_VERSION or "?"))


def audio_diagnostics_text():
    ffmpeg = ("✅ ffmpegあり（" + ("システム" if FFMPEG_SOURCE == "system"
              else "同梱版 imageio-ffmpeg") + "）") if FFMPEG_PATH else "❌ ffmpegなし"
    opus = "✅ Opusあり" if OPUS_LOADED else "⚠️ libopusなし（ffmpegでOpus変換して再生）"
    nacl = "✅ PyNaClあり" if NACL_AVAILABLE else "❌ PyNaClなし（ボイス暗号化不可）"
    return ffmpeg + " ／ " + opus + " ／ " + nacl + " ／ " + davey_text()


def dave_state(voice):
    """DAVE（E2EE）セッションの状態。内部属性が無ければ None のまま返す。"""
    state = {"protocolVersion": None, "canEncrypt": None,
             "sessionReady": None, "downgraded": None}
    try:
        conn = getattr(voice, "_connection", None)
        if conn is None:
            return state
        state["protocolVersion"] = getattr(conn, "dave_protocol_version", None)
        state["canEncrypt"] = bool(getattr(conn, "can_encrypt", False))
        session = getattr(conn, "dave_session", None)
        state["sessionReady"] = (
            bool(getattr(session, "ready", False)) if session is not None else False
        )
        state["downgraded"] = bool(getattr(conn, "dave_downgraded", False))
    except Exception:
        pass
    return state


def dave_ready(voice):
    state = dave_state(voice)
    # ステージチャンネル等DAVEなし（0）や、内部状態が取れない場合は止めない
    if state["protocolVersion"] in (0, None):
        return True
    return bool(state["canEncrypt"])


def dave_state_text(voice):
    state = dave_state(voice)
    if state["protocolVersion"] is None:
        return "DAVE状態不明"
    if state["protocolVersion"] == 0:
        return "DAVEなし（ステージチャンネル等）"
    if state["canEncrypt"]:
        return "✅ DAVE暗号化準備OK（v" + str(state["protocolVersion"]) + "）"
    return ("⚠️ DAVE暗号化準備中（v" + str(state["protocolVersion"])
            + "・セッションready=" + str(state["sessionReady"]) + "）")


async def wait_dave_ready(voice, timeout=12.0):
    """再生前にDAVE暗号化の準備完了を待つ。

    準備前に送ったフレームは未暗号化のまま出て、聞く側で捨てられて
    無音になる（発言マークだけ出る）ため、ここで待ってから再生する。
    """
    if dave_ready(voice):
        return True
    channel = getattr(voice, "channel", None)
    humans = []
    try:
        humans = [m for m in (channel.members if channel else []) if not m.bot]
    except Exception:
        humans = []
    if channel is not None and not humans:
        return True  # 誰も聞いていないので待たない
    print("⏳ DAVE暗号化の準備待ち… " + dave_state_text(voice)
          + "（davey " + (DAVEY_VERSION or "なし") + "）", flush=True)
    started = time.time()
    while time.time() - started < timeout:
        await asyncio.sleep(0.25)
        if not voice.is_connected():
            return False
        if dave_ready(voice):
            print("✅ DAVE暗号化の準備OK（"
                  + str(round(time.time() - started, 1)) + "秒待ちました）", flush=True)
            return True
    print("⚠️ DAVE暗号化の準備が終わりません: " + dave_state_text(voice)
          + " ／ " + versions_text(), flush=True)
    return False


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
    current.setdefault("volume", 1.0)
    current.setdefault("auto_read", True)
    if not isinstance(current.get("dictionary"), dict):
        current["dictionary"] = {}
    return current


def apply_dictionary(text, settings):
    dictionary = settings.get("dictionary") or {}
    for word in sorted(dictionary, key=len, reverse=True):
        if word:
            text = text.replace(word, str(dictionary[word]))
    return text


def clean_plain_text(text, settings):
    """スラッシュコマンド /say 用。メンション等も読みやすくする。"""
    text = str(text or "")
    text = re.sub(r"https?://\S+", "URL省略", text)
    text = re.sub(r"<@!?\d+>", "メンション", text)
    text = re.sub(r"<#\d+>", "チャンネル", text)
    text = re.sub(r"<@&\d+>", "ロール", text)
    text = re.sub(r"<a?:([A-Za-z0-9_]+):\d+>", r"\1", text)
    fence = chr(96) * 3
    text = re.sub(fence + ".*?" + fence, "コード省略", text, flags=re.S)
    text = apply_dictionary(text, settings)
    text = re.sub(r"[*_~>|#]", "", text).replace(chr(96), "")
    text = re.sub(r"(.)\1{4,}", r"\1\1\1", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:MAX_TEXT]


def status_snapshot():
    connected = []
    queue_total = 0
    for guild in client.guilds:
        voice = guild.voice_client
        queue = queues.get(guild.id)
        queued = queue.qsize() if queue else 0
        queue_total += queued
        if voice and voice.is_connected():
            text_channel = guild.get_channel(read_channels.get(guild.id) or 0)
            connected.append({
                "guild": guild.name,
                "voiceChannel": voice.channel.name if voice.channel else "",
                "textChannel": text_channel.name if text_channel else "",
                "queue": queued,
                "speaking": bool(speaking.get(guild.id)),
                "current": (speaking.get(guild.id) or "")[:60],
                "dave": dave_state(voice),
            })
    speaking_count = len([g for g in speaking if speaking.get(g)])
    if speaking_count:
        state, label = "speaking", "🔊 読み上げ中"
    elif connected:
        state, label = "waiting", "💤 待機中（接続中・読み上げ待ち）"
    else:
        state, label = "ready", "✅ 起動中・待機中（未接続）"
    return {
        "version": TTS_BOT_VERSION,
        "state": state,
        "label": label,
        "botName": str(client.user) if client.user else "",
        "guildCount": len(client.guilds),
        "connected": connected,
        "connectedCount": len(connected),
        "queueTotal": queue_total,
        "speakingCount": speaking_count,
        "engine": "VOICEVOX" if DEFAULT_ENGINE == "voicevox" else "gTTS",
        "latencyMs": round(client.latency * 1000) if client.latency == client.latency else None,
        "uptimeSec": int(time.time() - started_at),
        "slashGuilds": len(slash_synced_guilds),
        "ffmpeg": {"available": bool(FFMPEG_PATH), "source": FFMPEG_SOURCE},
        "opusLoaded": OPUS_LOADED,
        "naclAvailable": NACL_AVAILABLE,
        "versions": {
            "discordPy": DISCORD_PY_VERSION,
            "davey": DAVEY_VERSION,
            "pynacl": NACL_VERSION,
            "aiohttp": AIOHTTP_VERSION,
        },
        "daveyOk": bool(DAVEY_VERSION) and not DAVEY_SILENT_BUG,
        "audio": dict(audio_stats),
    }


def emit_status(event, message=None):
    """人間向けログ＋ /runner一覧用の状態通知（[TTS_STATUS]行は一覧側で拾う）。"""
    if message:
        print(message, flush=True)
    try:
        payload = status_snapshot()
        payload["event"] = event
        payload["lastMessage"] = message or ""
        payload["updatedAt"] = time.time()
        print("[TTS_STATUS] " + json.dumps(payload, ensure_ascii=False), flush=True)
    except Exception:
        pass


async def refresh_presence():
    """Discord上のBotステータスに、読み上げ中／待機中を表示する。"""
    try:
        snap = status_snapshot()
        if snap["speakingCount"]:
            activity = discord.Activity(
                type=discord.ActivityType.listening,
                name="読み上げ中 🔊 /status で確認",
            )
            status = discord.Status.online
        elif snap["connectedCount"]:
            activity = discord.Activity(
                type=discord.ActivityType.listening,
                name="待機中 💤 メッセージ待ち",
            )
            status = discord.Status.online
        else:
            activity = discord.Activity(
                type=discord.ActivityType.listening,
                name="/join で読み上げ開始",
            )
            status = discord.Status.idle
        await client.change_presence(status=status, activity=activity)
    except Exception:
        pass


async def announce_status(event, message=None):
    emit_status(event, message)
    await refresh_presence()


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


def check_audio(audio, engine):
    if not audio or len(audio) < 200:
        raise RuntimeError(
            engine + "の音声データが空でした（" + str(len(audio or b"")) + "バイト）"
        )
    return audio


def verify_audio(audio, engine):
    """合成した音声ファイルの形式と長さを検証する（無音の切り分け用）。

    形式が不明・極端に短い場合は、再生しても聞こえないので例外にする。
    """
    info = {"format": "unknown", "durationSec": None}
    if audio[:4] == b"RIFF" and audio[8:12] == b"WAVE":
        try:
            with wave.open(io.BytesIO(audio), "rb") as wf:
                rate = wf.getframerate()
                frames = wf.getnframes()
                info["format"] = ("wav " + str(wf.getnchannels()) + "ch "
                                  + str(rate) + "Hz")
                if rate:
                    info["durationSec"] = round(frames / rate, 2)
        except Exception as exc:
            raise RuntimeError(engine + "のWAVが壊れています: " + str(exc))
    elif audio[:4] == b"OggS":
        info["format"] = "ogg/opus"
    elif audio[:3] == b"ID3" or (
        len(audio) > 2 and audio[0] == 0xFF and (audio[1] & 0xE0) == 0xE0
    ):
        info["format"] = "mp3"
        # ID3v2タグを飛ばして最初のMP3フレームからビットレートを読み、長さを概算
        offset = 0
        if audio[:3] == b"ID3" and len(audio) > 10:
            size = ((audio[6] & 0x7F) << 21) | ((audio[7] & 0x7F) << 14) \
                | ((audio[8] & 0x7F) << 7) | (audio[9] & 0x7F)
            offset = 10 + size
        bitrates_v1 = [0, 32, 40, 48, 56, 64, 80, 96,
                       112, 128, 160, 192, 224, 256, 320]
        bitrates_v2 = [0, 8, 16, 24, 32, 40, 48, 56,
                       64, 80, 96, 112, 128, 144, 160]
        for pos in range(offset, min(len(audio) - 3, offset + 4096)):
            if audio[pos] == 0xFF and (audio[pos + 1] & 0xE0) == 0xE0:
                version = (audio[pos + 1] >> 3) & 0x03
                index = (audio[pos + 2] >> 4) & 0x0F
                table = bitrates_v1 if version == 3 else bitrates_v2
                if 0 < index < len(table) and table[index]:
                    info["durationSec"] = round(
                        len(audio) * 8 / (table[index] * 1000), 2
                    )
                    info["format"] = "mp3 " + str(table[index]) + "kbps"
                break
    else:
        raise RuntimeError(
            engine + "の音声形式が不明です（" + str(len(audio)) + "バイト・先頭 "
            + audio[:4].hex() + "）。合成に失敗している可能性があります"
        )
    if info["durationSec"] is not None and info["durationSec"] < 0.1:
        raise RuntimeError(
            engine + "の音声が短すぎます（約" + str(info["durationSec"]) + "秒）"
        )
    return info


def make_beep_audio():
    """診断用ビープ音（880Hz・1.2秒・ステレオWAV）をその場で作る。

    合成（gTTS/VOICEVOX）を通らないので、ビープが聞こえて声が聞こえない
    場合は合成側、両方聞こえない場合はDAVE・権限・音量側の問題と切り分けできる。
    """
    rate = 48000
    seconds = 1.2
    freq = 880
    total = int(rate * seconds)
    frames = bytearray()
    for i in range(total):
        envelope = min(1.0, i / (rate * 0.02), (total - i) / (rate * 0.05))
        if envelope < 0:
            envelope = 0
        sample = int(0.5 * 32767 * envelope
                     * math.sin(2 * math.pi * freq * i / rate))
        frames += struct.pack("<hh", sample, sample)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(bytes(frames))
    return buf.getvalue()


async def synth_gtts_retry(text):
    """gTTSは一時的な制限・通信失敗が多いので、少し待って再試行する。"""
    last_exc = None
    for attempt in range(3):
        try:
            audio = await asyncio.wait_for(
                asyncio.to_thread(synth_gtts, text), timeout=25
            )
            return check_audio(audio, "gTTS")
        except Exception as exc:
            last_exc = exc
            print("gTTS合成失敗（" + str(attempt + 1) + "/3回目）:",
                  type(exc).__name__, exc, flush=True)
            if attempt < 2:
                await asyncio.sleep(1.5 * (attempt + 1))
    raise RuntimeError("gTTSで合成できませんでした: " + str(last_exc))


async def synth(text, settings):
    """(音声データ, 実際に使ったエンジン) を返す。

    主エンジンが失敗したら、もう一方（VOICEVOX⇔gTTS）へ自動で切り替える。
    両方失敗したら理由入りの例外を投げ、呼び出し側で表示する。
    """
    engine = settings.get("engine", DEFAULT_ENGINE)
    order = []
    if engine == "voicevox" and VOICEVOX_URL:
        order = ["voicevox", "gtts"]
    elif engine == "voicevox":
        print("VOICEVOX_URL未設定のためgTTSで読み上げます", flush=True)
        order = ["gtts"]
    elif VOICEVOX_URL:
        order = ["gtts", "voicevox"]
    else:
        order = ["gtts"]
    errors = []
    for name in order:
        started = time.time()
        try:
            if name == "voicevox":
                audio = check_audio(await synth_voicevox(text, settings), "VOICEVOX")
            else:
                audio = await synth_gtts_retry(text)
            verified = verify_audio(audio, name)
            audio_stats["synthOk"] += 1
            audio_stats["lastEngine"] = name
            audio_stats["lastAudioBytes"] = len(audio)
            audio_stats["lastFormat"] = verified["format"]
            audio_stats["lastDurationSec"] = verified["durationSec"]
            print("🎵 音声合成OK: " + name + " " + str(len(audio)) + "バイト"
                  + " ／ " + verified["format"]
                  + (" ／ 約" + str(verified["durationSec"]) + "秒"
                     if verified["durationSec"] is not None else "")
                  + "（" + str(round((time.time() - started) * 1000)) + "ms）",
                  flush=True)
            return audio, name
        except Exception as exc:
            errors.append(name + ": " + str(exc))
            print("⚠️ 音声合成エラー（" + name + "）:", exc, flush=True)
    audio_stats["synthFail"] += 1
    raise RuntimeError("音声合成に失敗しました（" + " ／ ".join(errors) + "）")


def volume_of(settings):
    try:
        volume = float(settings.get("volume", 1.0))
    except (TypeError, ValueError):
        volume = 1.0
    return max(0.1, min(2.0, volume))


def make_source(audio, settings, prefer_opus):
    """再生ソースを作る。libopusが無い環境ではffmpegでOpus変換して送る。

    注意: FFmpegOpusAudio に codec="libopus" を渡すと discord.py は
    コピー（再エンコードなし）扱いにしてしまうため、codecは指定しない。
    音量はffmpegのvolumeフィルタで掛ける（既定1.0＝等倍）。
    """
    speed = float(settings.get("speed", 1.0))
    volume = volume_of(settings)
    filters = ["volume=" + format(volume, ".2f")]
    if abs(speed - 1.0) > 0.01:
        filters.append("atempo=" + str(speed))
    options = "-filter:a " + ",".join(filters)
    if prefer_opus or not OPUS_LOADED:
        return discord.FFmpegOpusAudio(
            io.BytesIO(audio), pipe=True, executable=FFMPEG_PATH,
            bitrate=128, options=options,
        ), "opus"
    source = discord.FFmpegPCMAudio(
        io.BytesIO(audio), pipe=True, executable=FFMPEG_PATH, options=options,
    )
    return discord.PCMVolumeTransformer(source, volume=1.0), "pcm"


class CountingSource(discord.AudioSource):
    """実際に送ったパケット数・バイト数を数える（無音の切り分け用）。"""

    def __init__(self, source):
        self.source = source
        self.packets = 0
        self.bytes_sent = 0
        self.silence_packets = 0

    def read(self):
        data = self.source.read()
        if data:
            self.packets += 1
            self.bytes_sent += len(data)
            if data == b"\xf8\xff\xfe" or not any(data):
                self.silence_packets += 1
        return data

    def is_opus(self):
        try:
            return bool(self.source.is_opus())
        except Exception:
            return False

    def cleanup(self):
        try:
            self.source.cleanup()
        except Exception:
            pass


async def play_once(voice, source):
    """再生して終わるまで待つ。再生エラーは握り潰さず例外で返す。"""
    done = asyncio.Event()
    result = {}
    loop = asyncio.get_running_loop()

    def after(err):
        result["error"] = err
        loop.call_soon_threadsafe(done.set)

    voice.play(source, after=after)
    try:
        await asyncio.wait_for(done.wait(), timeout=180)
    except asyncio.TimeoutError:
        try:
            voice.stop()
        except Exception:
            pass
        raise RuntimeError("再生が終わらなかったため止めました（180秒）")
    if result.get("error") is not None:
        raise RuntimeError("再生エラー: " + str(result["error"]))


async def notify_read_error(guild, text):
    """読み上げ失敗をテキストチャンネルにも知らせる（60秒に1回まで）。"""
    now = time.time()
    if now - last_error_notice.get(guild.id, 0) < 60:
        return
    last_error_notice[guild.id] = now
    channel = guild.get_channel(read_channels.get(guild.id) or 0)
    if channel is None:
        return
    try:
        await channel.send(
            "⚠️ 読み上げに失敗しました: " + text[:300]
            + "\n/status で音声まわりの状態（ffmpeg・Opus・合成成功/失敗）を確認できます"
        )
    except Exception:
        pass


async def worker(guild_id):
    queue = queues.setdefault(guild_id, asyncio.Queue())
    while True:
        item = await queue.get()
        if isinstance(item, str):
            item = {"text": item}
        text = str(item.get("text") or "")
        is_beep = bool(item.get("beep"))
        guild = client.get_guild(guild_id)
        try:
            voice = guild.voice_client if guild else None
            if not voice or not voice.is_connected():
                emit_status("error", "⚠️ ボイス未接続のため読み上げを飛ばしました: 「"
                            + text[:60] + "」（/join し直してください）")
                continue
            if not FFMPEG_PATH:
                raise RuntimeError(
                    "ffmpegがありません（システムにも同梱版にも見つかりません）。"
                    "/runnerで読み上げBotを再作成して依存を入れ直してください"
                )
            if not NACL_AVAILABLE:
                raise RuntimeError(
                    "PyNaClがありません（ボイス暗号化に必須）。"
                    "/runnerで読み上げBotを再作成して依存を入れ直してください"
                )
            if not DAVEY_VERSION:
                raise RuntimeError(
                    "daveyがありません（DAVE/E2EEに必須）。"
                    "/runnerで同じトークンを押して再作成し、依存を入れ直してください"
                )
            speaking[guild_id] = text
            await announce_status(
                "speaking",
                "🔊 読み上げ開始: " + guild.name + "「" + text[:60] + "」"
                + "（待ち " + str(queue.qsize()) + "件）",
            )
            settings = get_settings(guild_id)
            if is_beep:
                audio = make_beep_audio()
                engine = "beep"
                verified = verify_audio(audio, engine)
                audio_stats["lastEngine"] = engine
                audio_stats["lastAudioBytes"] = len(audio)
                audio_stats["lastFormat"] = verified["format"]
                audio_stats["lastDurationSec"] = verified["durationSec"]
                print("🔔 診断ビープ音を再生します（合成を通らないテスト音・"
                      + verified["format"] + "・約"
                      + str(verified["durationSec"]) + "秒）", flush=True)
            else:
                audio, engine = await synth(text, settings)
            voice = guild.voice_client
            if not voice or not voice.is_connected():
                raise RuntimeError("合成中にボイスから切断されました（/join し直してください）")
            # DAVE暗号化の準備前に送ると未暗号化フレームが捨てられて無音になる
            if not await wait_dave_ready(voice):
                if not voice.is_connected():
                    raise RuntimeError("ボイスから切断されました（/join し直してください）")
                audio_stats["playFail"] += 1
                raise RuntimeError(
                    "DAVE暗号化の準備が終わらないため再生を止めました（このまま送ると無音になります）。"
                    + dave_state_text(voice) + " ／ " + versions_text()
                    + "。/leave → /join し直すか、直らなければ/runnerで同じトークンを"
                    "押して再作成し、依存（davey 0.1系）を入れ直してください"
                )
            # まず通常方式、再生エラーならOpus変換方式でもう一度だけ試す
            last_exc = None
            for prefer_opus in ([False, True] if OPUS_LOADED else [True]):
                source, mode = make_source(audio, settings, prefer_opus)
                counting = CountingSource(source)
                play_started = time.time()
                try:
                    await play_once(voice, counting)
                    if counting.packets == 0:
                        raise RuntimeError(
                            "ffmpegから音声パケットが出ませんでした（0パケット・"
                            + mode + "方式）。音声データかffmpegの問題です"
                        )
                    play_sec = round(time.time() - play_started, 2)
                    audio_stats["playOk"] += 1
                    audio_stats["lastError"] = ""
                    audio_stats["lastPackets"] = counting.packets
                    audio_stats["lastPlayBytes"] = counting.bytes_sent
                    audio_stats["lastMode"] = mode
                    audio_stats["lastVolume"] = volume_of(settings)
                    audio_stats["lastPlaySec"] = play_sec
                    print("🔊 再生OK: " + engine + " / " + mode + "方式"
                          + " ／ " + str(counting.packets) + "パケット"
                          + "（約" + str(round(counting.packets * 0.02, 1)) + "秒分・"
                          + str(counting.bytes_sent) + "バイト・無音"
                          + str(counting.silence_packets) + "パケット）"
                          + " ／ 音量" + format(volume_of(settings), ".2f")
                          + " ／ 実再生" + str(play_sec) + "秒"
                          + " ／ " + dave_state_text(voice)
                          + "（ffmpeg: " + FFMPEG_SOURCE + "）", flush=True)
                    if counting.silence_packets >= counting.packets:
                        print("⚠️ 送ったパケットが全部無音でした。"
                              "合成音声か音量設定を確認してください", flush=True)
                    last_exc = None
                    break
                except Exception as exc:
                    last_exc = exc
                    print("⚠️ 再生失敗（" + mode + "方式・"
                          + str(counting.packets) + "パケット送信後）:",
                          exc, flush=True)
                    if not voice.is_connected():
                        break
            if last_exc is not None:
                audio_stats["playFail"] += 1
                raise last_exc
        except Exception as exc:
            audio_stats["lastError"] = str(exc)[:300]
            emit_status("error", "⚠️ 読み上げエラー: " + str(exc)
                        + " ／ " + audio_diagnostics_text())
            if guild is not None:
                await notify_read_error(guild, str(exc))
        finally:
            speaking.pop(guild_id, None)
            queue.task_done()
            await announce_status(
                "waiting",
                "💤 読み上げ終了・待機中（待ち " + str(queue.qsize()) + "件）"
                if queue.qsize() == 0 else None,
            )


def ensure_worker(guild_id):
    task = workers.get(guild_id)
    if not task or task.done():
        workers[guild_id] = asyncio.create_task(worker(guild_id))


async def enqueue_text(guild_id, text):
    queue = queues.setdefault(guild_id, asyncio.Queue())
    if queue.qsize() >= MAX_QUEUE:
        emit_status("queue-full", "⚠️ 読み上げの待ち行列がいっぱいです（" + str(MAX_QUEUE) + "件）")
        return False
    await queue.put({"text": text})
    ensure_worker(guild_id)
    emit_status("queued", None)
    return True


async def enqueue_beep(guild_id):
    queue = queues.setdefault(guild_id, asyncio.Queue())
    if queue.qsize() >= MAX_QUEUE:
        emit_status("queue-full", "⚠️ 読み上げの待ち行列がいっぱいです（" + str(MAX_QUEUE) + "件）")
        return False
    await queue.put({"beep": True, "text": "🔔 診断ビープ音"})
    ensure_worker(guild_id)
    emit_status("queued", None)
    return True


async def enqueue(message, text):
    return await enqueue_text(message.guild.id, text)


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
    "ボイスチャンネルに入って /join すると、そのテキストチャンネルを読み上げます\n"
    "/join … 参加して読み上げ開始\n"
    "/leave … 退出\n"
    "/say 文章 … その文章だけ読み上げ\n"
    "/skip … 今の読み上げを飛ばす\n"
    "/stop … 読み上げと待ち行列を止める\n"
    "/auto … 自動読み上げのON/OFF・確認\n"
    "/voice … 今の声の表示・切替（gTTS/VOICEVOX・話者ID・一覧）\n"
    "/speed … 読み上げ速度（0.5〜2.0）\n"
    "/dict add 単語 読み方 … 辞書に追加（例: /dict add 草 わら）\n"
    "/dict del 単語 … 辞書から削除\n"
    "/dict list … 辞書を表示\n"
    "/status … 動いているか・接続先・待ち行列・音声まわりを確認\n"
    "/test … テスト読み上げ（合成した声が聞こえるか確認）\n"
    "/beep … 診断ビープ音（合成を通らないテスト音。無音の切り分け用）\n"
    "/volume … 音量の表示・変更（0.1〜2.0）\n"
    "/ping … 応答速度\n"
    "/help … この説明\n"
    "※ !join / !leave 等の旧コマンドもそのまま使えます"
)


def status_text(guild=None):
    snap = status_snapshot()
    lines = [
        snap["label"],
        "Bot: " + (snap["botName"] or "起動中…")
        + " ／ 参加サーバー " + str(snap["guildCount"]) + "件"
        + " ／ スラッシュコマンド登録 " + str(snap["slashGuilds"]) + "サーバー",
        "声: " + snap["engine"]
        + " ／ 応答 " + (str(snap["latencyMs"]) + "ms" if snap["latencyMs"] is not None else "確認中")
        + " ／ 稼働 " + str(snap["uptimeSec"] // 60) + "分",
        "音声まわり: " + audio_diagnostics_text(),
        "バージョン: " + versions_text(),
        "合成 成功" + str(audio_stats["synthOk"]) + "回／失敗" + str(audio_stats["synthFail"])
        + "回 ／ 再生 成功" + str(audio_stats["playOk"]) + "回／失敗"
        + str(audio_stats["playFail"]) + "回"
        + (" ／ 最終再生: " + str(audio_stats["lastPackets"]) + "パケット・"
           + str(audio_stats["lastMode"]) + "方式・音量"
           + str(audio_stats["lastVolume"])
           if audio_stats["lastPackets"] else "")
        + (" ／ 最終エラー: " + audio_stats["lastError"] if audio_stats["lastError"] else ""),
        "音が出ないとき: /beep（診断ビープ音）→ /test（テスト読み上げ）の順に試してください。"
        "ビープだけ聞こえる場合は合成側、両方聞こえない場合はDAVE・権限・自分の音量設定を確認してください",
    ]
    if snap["connected"]:
        for item in snap["connected"]:
            lines.append(
                "🎧 " + item["guild"] + " / 🔊" + (item["voiceChannel"] or "?")
                + " / 💬" + (item["textChannel"] or "未設定")
                + " / 待ち " + str(item["queue"]) + "件"
                + (" / 読み上げ中「" + item["current"] + "」" if item["speaking"] else " / 待機中")
            )
            if item.get("dave"):
                dave = item["dave"]
                if dave.get("protocolVersion") in (0, None):
                    lines.append("　DAVE: なし／状態不明")
                elif dave.get("canEncrypt"):
                    lines.append("　✅ DAVE暗号化準備OK（v"
                                 + str(dave.get("protocolVersion")) + "）")
                else:
                    lines.append("　⚠️ DAVE暗号化準備中（この間は音が聞こえません。"
                                 "少し待つか /leave → /join し直してください）")
    else:
        lines.append("🎧 まだボイスチャンネルに接続していません。入って /join してください")
    if guild is not None and guild.voice_client:
        lines.append("このサーバーでは接続中です。自動読み上げは /auto で確認できます")
    return "\n".join(lines)


async def join_voice(guild, member, text_channel):
    """(成功したか, 表示文) を返す。/join と !join 共通。"""
    if not member or not getattr(member, "voice", None) or not member.voice.channel:
        return False, "先にボイスチャンネルに入ってから /join してください"
    if not FFMPEG_PATH:
        return False, (
            "ffmpegが無いためボイス再生できません（システムにも同梱版 imageio-ffmpeg "
            "にも見つかりません）。/runnerで読み上げBotを再作成して、"
            "依存パッケージを入れ直してください"
        )
    if not NACL_AVAILABLE:
        return False, (
            "PyNaClが無いためボイス再生できません。"
            "/runnerで読み上げBotを再作成して、依存パッケージを入れ直してください"
        )
    if not DAVEY_VERSION:
        return False, (
            "daveyが無いためボイス再生できません（DAVE/E2EEに必須）。"
            "/runnerで同じトークンを押して再作成し、依存パッケージを入れ直してください"
        )
    voice_channel = member.voice.channel
    perms = voice_channel.permissions_for(guild.me)
    if not perms.connect or not perms.speak:
        return False, (
            "ボイスチャンネルの「接続」「発言」権限がありません。"
            "招待リンクから権限付きで入れ直すか、チャンネル権限を確認してください"
        )
    try:
        if guild.voice_client:
            await guild.voice_client.move_to(voice_channel)
        else:
            # ミュート・スピーカーミュート状態で入らないよう明示する
            await voice_channel.connect(self_deaf=False, self_mute=False)
    except Exception as exc:
        emit_status("error", "⚠️ ボイスチャンネルに入れませんでした: " + str(exc))
        return False, "ボイスチャンネルに入れませんでした: " + str(exc)
    read_channels[guild.id] = text_channel.id
    settings = get_settings(guild.id)
    settings["auto_read"] = True
    save_settings()
    ensure_worker(guild.id)
    warnings = []
    if DAVEY_SILENT_BUG:
        warnings.append(
            "⚠️ davey " + DAVEY_VERSION + " は無音になる組み合わせです。"
            "/runnerで同じトークンを押して再作成し、davey 0.1系へ入れ直してください"
        )
    me_voice = getattr(guild.me, "voice", None)
    if me_voice is not None:
        if getattr(me_voice, "mute", False):
            warnings.append(
                "⚠️ Botがサーバーミュートされています。管理者にミュート解除を"
                "お願いしてください（解除されるまで音は出ません）"
            )
        if getattr(me_voice, "self_mute", False):
            warnings.append("⚠️ Botが自分でミュート状態です。/leave → /join し直してください")
        if getattr(me_voice, "suppress", False):
            warnings.append(
                "⚠️ ステージチャンネルで発言が許可されていません。"
                "モデレーターにスピーカーへ招待してもらってください"
            )
            try:
                await guild.me.request_to_speak()
            except Exception:
                pass
    message = (
        "🔊 読み上げを開始します（" + guild.name + " / 🔊" + voice_channel.name
        + " / 💬" + text_channel.name + "）。/leave で退出、/status で状態確認できます"
        + "\n音声まわり: " + audio_diagnostics_text()
        + "\nまず診断ビープ音、続けてテスト読み上げが流れます"
        + ("".join("\n" + warning for warning in warnings))
    )
    await announce_status("joined", "🎧 接続しました: " + guild.name
                          + " / 🔊" + voice_channel.name + " / 💬" + text_channel.name
                          + " ／ " + audio_diagnostics_text()
                          + " ／ " + dave_state_text(guild.voice_client)
                          + (" ／ " + " ".join(warnings) if warnings else ""))
    await enqueue_beep(guild.id)
    await enqueue_text(guild.id, "読み上げを開始します。テストです")
    return True, message


async def leave_voice(guild):
    clear_queue(guild.id)
    speaking.pop(guild.id, None)
    was_connected = bool(guild.voice_client)
    if guild.voice_client:
        await guild.voice_client.disconnect()
    read_channels.pop(guild.id, None)
    await announce_status(
        "left",
        "👋 退出しました: " + guild.name if was_connected else None,
    )
    return "退出しました" if was_connected else "接続していません（/join で開始できます）"


async def send_help(channel):
    await channel.send(HELP_TEXT)


async def voice_command_result(args, settings):
    """表示文を返す。/voice と !voice 共通。"""
    if not args:
        engine = settings.get("engine", DEFAULT_ENGINE)
        return (
            "今の声: " + ("VOICEVOX（話者ID " + str(settings.get("speaker")) + "）"
                           if engine == "voicevox" else "gTTS（無料）")
            + " / 速度 " + str(settings.get("speed", 1.0))
            + "\n変更: /voice（種類・話者ID） / /speed 1.2"
        )
    arg = str(args[0]).lower()
    if arg in ("gtts", "google"):
        settings["engine"] = "gtts"
        save_settings()
        return "声を gTTS（無料）に切り替えました"
    if arg in ("voicevox", "vv"):
        if not VOICEVOX_URL:
            return (
                "VOICEVOX_URLが未設定です。/runnerの環境変数にVOICEVOXエンジンのURLを"
                "設定して再起動するか、gTTSを使ってください"
            )
        settings["engine"] = "voicevox"
        save_settings()
        return "声を VOICEVOX（話者ID " + str(settings.get("speaker")) + "）に切り替えました"
    if arg in ("list", "一覧"):
        if not VOICEVOX_URL:
            return "VOICEVOX_URL未設定のため話者一覧は取得できません（gTTS使用中）"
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
            return "VOICEVOX話者一覧（/voice で話者IDを指定）\n" + "\n".join(lines[:40])
        except Exception as exc:
            return "話者一覧を取得できませんでした: " + str(exc)
    if arg.isdigit():
        if not VOICEVOX_URL:
            return "話者IDの変更にはVOICEVOX_URLの設定が必要です（今はgTTS）"
        settings["engine"] = "voicevox"
        settings["speaker"] = int(arg)
        save_settings()
        return "VOICEVOXの話者IDを " + arg + " に変更しました"
    return "使い方: /voice（表示） / 種類を選んで切替 / 話者IDを指定 / 一覧"


async def handle_voice_command(message, args, settings):
    await message.channel.send(await voice_command_result(args, settings))


def dict_command_result(args, settings):
    """表示文を返す。/dict と !dict 共通。"""
    dictionary = settings.setdefault("dictionary", {})
    if not args or args[0] in ("list", "一覧"):
        if not dictionary:
            return "辞書は空です。/dict add 単語 読み方 で追加できます"
        lines = [word + " → " + str(reading) for word, reading in list(dictionary.items())[:50]]
        return "📖 読み上げ辞書\n" + "\n".join(lines)
    action = args[0]
    if action in ("add", "追加") and len(args) >= 3:
        word = args[1]
        reading = " ".join(args[2:])
        dictionary[word] = reading
        save_settings()
        return "辞書に追加しました: " + word + " → " + reading
    if action in ("del", "delete", "削除") and len(args) >= 2:
        word = args[1]
        if word in dictionary:
            del dictionary[word]
            save_settings()
            return "辞書から削除しました: " + word
        return "その単語は辞書にありません: " + word
    return "使い方: /dict add 単語 読み方 / /dict del 単語 / /dict list"


async def handle_dict_command(message, args, settings):
    await message.channel.send(dict_command_result(args, settings))


# ---------- スラッシュコマンド（/コマンド） ----------
# サーバーごとに登録するので、招待直後・起動直後からすぐ使えます。
# 招待リンクには applications.commands スコープが必要です（/runnerの招待リンク使用）。

def guild_only(interaction):
    return interaction.guild is not None


async def reply(interaction, text, ephemeral=True):
    if interaction.response.is_done():
        await interaction.followup.send(text, ephemeral=ephemeral)
    else:
        await interaction.response.send_message(text, ephemeral=ephemeral)


@tree.command(name="join", description="ボイスチャンネルに参加して読み上げを開始します")
@app_commands.guild_only()
async def slash_join(interaction: discord.Interaction):
    await interaction.response.defer()
    _ok, message = await join_voice(interaction.guild, interaction.user, interaction.channel)
    await interaction.followup.send(message)


@tree.command(name="leave", description="ボイスチャンネルから退出します")
@app_commands.guild_only()
async def slash_leave(interaction: discord.Interaction):
    await interaction.response.defer()
    await interaction.followup.send(await leave_voice(interaction.guild))


@tree.command(name="say", description="指定した文章だけを読み上げます")
@app_commands.describe(text="読み上げる文章")
@app_commands.guild_only()
async def slash_say(interaction: discord.Interaction, text: str):
    if not interaction.guild.voice_client:
        await reply(interaction, "先にボイスチャンネルで /join してください")
        return
    cleaned = clean_plain_text(text, get_settings(interaction.guild.id))
    if not cleaned:
        await reply(interaction, "読み上げる文章がありません")
        return
    queued = await enqueue_text(interaction.guild.id, cleaned)
    await reply(
        interaction,
        "🔊 読み上げます: 「" + cleaned[:60] + "」" if queued
        else "待ち行列がいっぱいです。少し待ってください",
    )


@tree.command(name="skip", description="今の読み上げを飛ばします")
@app_commands.guild_only()
async def slash_skip(interaction: discord.Interaction):
    voice = interaction.guild.voice_client
    if voice and voice.is_playing():
        voice.stop()
        emit_status("skipped", "⏭️ 読み上げをスキップしました: " + interaction.guild.name)
        await reply(interaction, "スキップしました")
    else:
        await reply(interaction, "今は読み上げていません（/status で確認できます）")


@tree.command(name="stop", description="読み上げと待ち行列を止めます")
@app_commands.guild_only()
async def slash_stop(interaction: discord.Interaction):
    clear_queue(interaction.guild.id)
    voice = interaction.guild.voice_client
    if voice and voice.is_playing():
        voice.stop()
    await announce_status("stopped-reading", "⏹️ 読み上げを止めました: " + interaction.guild.name)
    await reply(interaction, "読み上げを止めました（接続はそのままです。/leave で退出）")


@tree.command(name="auto", description="自動読み上げのON/OFF・確認をします")
@app_commands.describe(mode="on / off / 確認")
@app_commands.choices(mode=[
    app_commands.Choice(name="確認する", value="show"),
    app_commands.Choice(name="ONにする", value="on"),
    app_commands.Choice(name="OFFにする", value="off"),
])
@app_commands.guild_only()
async def slash_auto(interaction: discord.Interaction, mode: app_commands.Choice[str] = None):
    settings = get_settings(interaction.guild.id)
    value = mode.value if mode else "show"
    if value == "show":
        await reply(interaction, "自動読み上げ: " + ("ON" if settings.get("auto_read") else "OFF")
                    + "（/auto で変更できます）")
        return
    settings["auto_read"] = value == "on"
    save_settings()
    await reply(interaction, "自動読み上げを" + ("ON" if settings["auto_read"] else "OFF") + "にしました")


dict_group = app_commands.Group(name="dict", description="読み上げ辞書を管理します")


@dict_group.command(name="add", description="辞書に追加します（例: 草 → わら）")
@app_commands.describe(word="単語", reading="読み方")
@app_commands.guild_only()
async def slash_dict_add(interaction: discord.Interaction, word: str, reading: str):
    settings = get_settings(interaction.guild.id)
    await reply(interaction, dict_command_result(["add", word, reading], settings))


@dict_group.command(name="del", description="辞書から削除します")
@app_commands.describe(word="削除する単語")
@app_commands.guild_only()
async def slash_dict_del(interaction: discord.Interaction, word: str):
    settings = get_settings(interaction.guild.id)
    await reply(interaction, dict_command_result(["del", word], settings))


@dict_group.command(name="list", description="辞書を表示します")
@app_commands.guild_only()
async def slash_dict_list(interaction: discord.Interaction):
    settings = get_settings(interaction.guild.id)
    await reply(interaction, dict_command_result(["list"], settings))


tree.add_command(dict_group)


@tree.command(name="voice", description="今の声の表示・切替をします")
@app_commands.describe(kind="声の種類・一覧", speaker="VOICEVOXの話者ID")
@app_commands.choices(kind=[
    app_commands.Choice(name="今の声を表示", value="show"),
    app_commands.Choice(name="gTTS（無料）", value="gtts"),
    app_commands.Choice(name="VOICEVOX", value="voicevox"),
    app_commands.Choice(name="VOICEVOX話者一覧", value="list"),
])
@app_commands.guild_only()
async def slash_voice(
    interaction: discord.Interaction,
    kind: app_commands.Choice[str] = None,
    speaker: app_commands.Range[int, 0, 999] = None,
):
    await interaction.response.defer(ephemeral=True)
    settings = get_settings(interaction.guild.id)
    if speaker is not None:
        text = await voice_command_result([str(speaker)], settings)
    elif kind and kind.value != "show":
        text = await voice_command_result([kind.value], settings)
    else:
        text = await voice_command_result([], settings)
    await interaction.followup.send(text, ephemeral=True)


@tree.command(name="speed", description="読み上げ速度の表示・変更をします（0.5〜2.0）")
@app_commands.describe(value="速度（例: 1.2）")
@app_commands.guild_only()
async def slash_speed(
    interaction: discord.Interaction,
    value: app_commands.Range[float, 0.5, 2.0] = None,
):
    settings = get_settings(interaction.guild.id)
    if value is None:
        await reply(interaction, "今の速度: " + str(settings.get("speed", 1.0)) + "（/speed 1.2 で変更）")
        return
    settings["speed"] = float(value)
    save_settings()
    await reply(interaction, "読み上げ速度を " + str(float(value)) + " に変更しました")


@tree.command(name="test", description="テスト読み上げをします（音が出るか確認）")
@app_commands.guild_only()
async def slash_test(interaction: discord.Interaction):
    if not interaction.guild.voice_client:
        await reply(interaction, "先にボイスチャンネルで /join してください")
        return
    queued = await enqueue_text(
        interaction.guild.id, "テストです。読み上げの音が聞こえていますか"
    )
    await reply(
        interaction,
        "🔊 テスト読み上げをします（" + audio_diagnostics_text() + "）"
        + ("。音が出ない場合は /status とこのチャンネルのエラー表示を確認してください"
           if queued else "。待ち行列がいっぱいです"),
    )


@tree.command(name="beep", description="診断ビープ音を鳴らします（無音の切り分け用）")
@app_commands.guild_only()
async def slash_beep(interaction: discord.Interaction):
    if not interaction.guild.voice_client:
        await reply(interaction, "先にボイスチャンネルで /join してください")
        return
    queued = await enqueue_beep(interaction.guild.id)
    await reply(
        interaction,
        "🔔 診断ビープ音を鳴らします（合成を通らないテスト音・"
        + dave_state_text(interaction.guild.voice_client) + "）"
        + ("。ビープが聞こえて /test の声が聞こえない場合は合成側、"
           "両方聞こえない場合はDAVE・権限・自分の音量設定を確認してください"
           if queued else "。待ち行列がいっぱいです"),
    )


@tree.command(name="volume", description="音量の表示・変更をします（0.1〜2.0）")
@app_commands.describe(value="音量（例: 1.5）")
@app_commands.guild_only()
async def slash_volume(
    interaction: discord.Interaction,
    value: app_commands.Range[float, 0.1, 2.0] = None,
):
    settings = get_settings(interaction.guild.id)
    if value is None:
        await reply(interaction, "今の音量: " + str(volume_of(settings))
                    + "（/volume 1.5 で変更。聞こえない場合は自分のDiscordの"
                    "ユーザー音量設定も確認してください）")
        return
    settings["volume"] = float(value)
    save_settings()
    await reply(interaction, "音量を " + str(float(value)) + " に変更しました（/beep で確認できます）")


@tree.command(name="status", description="動いているか・接続先・待ち行列を確認します")
@app_commands.guild_only()
async def slash_status(interaction: discord.Interaction):
    emit_status("status-check", None)
    await reply(interaction, status_text(interaction.guild))


@tree.command(name="ping", description="応答速度を確認します")
@app_commands.guild_only()
async def slash_ping(interaction: discord.Interaction):
    await reply(interaction, "🏓 " + str(round(client.latency * 1000)) + "ms（"
                + status_snapshot()["label"] + "）")


@tree.command(name="help", description="使い方を表示します")
@app_commands.guild_only()
async def slash_help(interaction: discord.Interaction):
    await reply(interaction, HELP_TEXT)


@tree.error
async def on_tree_error(interaction, error):
    print("⚠️ スラッシュコマンドエラー:", error, flush=True)
    try:
        await reply(interaction, "エラーが発生しました。/status と /runnerのログを確認してください")
    except Exception:
        pass


async def sync_slash_commands(guild):
    """サーバー単位で登録（即時反映）。失敗しても !コマンドは使えます。"""
    try:
        tree.copy_global_to(guild=guild)
        commands = await tree.sync(guild=guild)
        slash_synced_guilds.add(guild.id)
        emit_status(
            "slash-synced",
            "📡 スラッシュコマンド登録完了: " + guild.name + "（" + str(len(commands))
            + "件・/join /status 等が使えます）",
        )
        return True
    except discord.Forbidden:
        emit_status(
            "slash-forbidden",
            "⚠️ スラッシュコマンドを登録できませんでした: " + guild.name
            + "。/runnerの招待リンク（applications.commands付き）から入れ直してください"
            + "（!join等の旧コマンドはそのまま使えます）",
        )
    except Exception as exc:
        emit_status(
            "slash-error",
            "⚠️ スラッシュコマンド登録エラー: " + guild.name + "（" + str(exc)
            + "）。!join等の旧コマンドは使えます",
        )
    return False


async def heartbeat():
    """30秒ごとに状態を /runner一覧へ送り、動いていることを分かりやすくする。"""
    while True:
        await asyncio.sleep(30)
        try:
            emit_status("heartbeat", None)
            await refresh_presence()
        except Exception:
            pass


@client.event
async def on_ready():
    global heartbeat_task
    guild_names = "、".join(guild.name for guild in client.guilds) or "なし（招待待ち）"
    await announce_status(
        "ready",
        "✅ 起動完了: " + str(client.user) + "（ID: " + str(client.user.id) + "）"
        + " ／ 参加サーバー " + str(len(client.guilds)) + "件: " + guild_names
        + " ／ 声: " + ("VOICEVOX " + VOICEVOX_URL if DEFAULT_ENGINE == "voicevox" else "gTTS（無料）"),
    )
    emit_status(
        "audio-check" if FFMPEG_PATH and NACL_AVAILABLE and DAVEY_VERSION
        and not DAVEY_SILENT_BUG else "error",
        "🎧 音声まわり確認: " + audio_diagnostics_text()
        + " ／ バージョン: " + versions_text()
        + ("" if FFMPEG_PATH and DAVEY_VERSION and not DAVEY_SILENT_BUG
           else "（/runnerで同じトークンを押して再作成し、依存を入れ直してください）"),
    )
    for guild in list(client.guilds):
        await sync_slash_commands(guild)
    await announce_status(
        "ready",
        "✅ 準備OK・待機中です。ボイスチャンネルに入って /join してください"
        "（/status で状態確認、/help でコマンド一覧）",
    )
    if heartbeat_task is None or heartbeat_task.done():
        heartbeat_task = asyncio.create_task(heartbeat())


@client.event
async def on_guild_join(guild):
    await announce_status("guild-join", "🎉 サーバーに参加しました: " + guild.name)
    await sync_slash_commands(guild)
    await announce_status("ready", "✅ 準備OK・待機中です（" + guild.name + " で /join できます）")


@client.event
async def on_guild_remove(guild):
    slash_synced_guilds.discard(guild.id)
    read_channels.pop(guild.id, None)
    clear_queue(guild.id)
    speaking.pop(guild.id, None)
    await announce_status("guild-remove", "👋 サーバーから退出しました: " + guild.name)


@client.event
async def on_voice_state_update(member, before, after):
    guild = member.guild
    if member.id == client.user.id:
        if after.channel is None:
            read_channels.pop(guild.id, None)
            clear_queue(guild.id)
            speaking.pop(guild.id, None)
            await announce_status("disconnected", "👋 ボイスから切断されました: " + guild.name)
        else:
            await announce_status(
                "connected",
                "🎧 ボイス接続中: " + guild.name + " / 🔊" + after.channel.name,
            )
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
                    speaking.pop(guild.id, None)
                    await current.disconnect()
                    await announce_status(
                        "left",
                        "👋 誰もいなくなったため退出しました: " + guild.name,
                    )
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
            _ok, text = await join_voice(message.guild, message.author, channel)
            await channel.send(text)
            return

        if command in ("leave", "退出", "bye"):
            await channel.send(await leave_voice(message.guild))
            return

        if command in ("test", "テスト"):
            if not message.guild.voice_client:
                await channel.send("先にボイスチャンネルで /join してください")
            else:
                await enqueue_text(
                    message.guild.id, "テストです。読み上げの音が聞こえていますか"
                )
                await channel.send("🔊 テスト読み上げをします（"
                                   + audio_diagnostics_text() + "）")
            return

        if command in ("beep", "ビープ", "診断"):
            if not message.guild.voice_client:
                await channel.send("先にボイスチャンネルで /join してください")
            else:
                await enqueue_beep(message.guild.id)
                await channel.send(
                    "🔔 診断ビープ音を鳴らします（"
                    + dave_state_text(message.guild.voice_client) + "）"
                )
            return

        if command in ("volume", "音量"):
            if not args:
                await channel.send("今の音量: " + str(volume_of(settings))
                                   + "（!volume 1.5 で変更）")
                return
            try:
                volume = float(args[0])
            except ValueError:
                await channel.send("音量は数字で指定してください（例: !volume 1.5）")
                return
            if volume < 0.1 or volume > 2.0:
                await channel.send("音量は0.1〜2.0で指定してください")
                return
            settings["volume"] = volume
            save_settings()
            await channel.send("音量を " + str(volume) + " に変更しました（!beep で確認できます）")
            return

        if command in ("status", "状態"):
            emit_status("status-check", None)
            await channel.send(status_text(message.guild))
            return

        if command in ("help", "ヘルプ"):
            await send_help(channel)
            return

        if command == "ping":
            await channel.send("🏓 " + str(round(client.latency * 1000)) + "ms（" + status_snapshot()["label"] + "）")
            return

        if command in ("skip", "スキップ"):
            voice = message.guild.voice_client
            if voice and voice.is_playing():
                voice.stop()
                await channel.send("スキップしました")
            else:
                await channel.send("今は読み上げていません（/status で確認できます）")
            return

        if command in ("stop", "停止"):
            clear_queue(message.guild.id)
            voice = message.guild.voice_client
            if voice and voice.is_playing():
                voice.stop()
            await announce_status("stopped-reading", "⏹️ 読み上げを止めました: " + message.guild.name)
            await channel.send("読み上げを止めました（接続はそのままです。/leave で退出）")
            return

        if command in ("say", "読んで"):
            if not message.guild.voice_client:
                await channel.send("先にボイスチャンネルで /join してください")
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

    # 自動読み上げ（/joinしたテキストチャンネルのみ）
    if not settings.get("auto_read", True):
        return
    if read_channels.get(message.guild.id) != message.channel.id:
        return
    if not message.guild.voice_client:
        return
    text = clean_text(message, settings)
    if text:
        await enqueue(message, text)


print("⏳ 読み上げBotを起動しています… Discordへログイン中です", flush=True)
if not TOKEN:
    raise SystemExit("DISCORD_TOKEN が未設定です。/runner の環境変数入力欄で設定してください")

try:
    client.run(TOKEN)
except discord.LoginFailure:
    print("❌ ログイン失敗: トークンが間違っているか、リセット済みです。")
    print("Developer Portal → Bot → Reset Token で新しいトークンをコピーして、")
    print("/runner の環境変数 DISCORD_TOKEN を更新してください（Client Secretではありません）。")
    raise SystemExit(1)
except discord.PrivilegedIntentsRequired:
    print("❌ Intent不足: Developer Portal → Bot → Privileged Gateway Intents で")
    print("「Message Content Intent」をONにして保存し、再起動してください。")
    raise SystemExit(1)
except discord.HTTPException as exc:
    print("❌ Discord接続エラー:", exc)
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
    + '&integration_type=0&scope=bot+applications.commands';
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
