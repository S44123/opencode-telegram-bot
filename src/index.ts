import fs from "node:fs"
import { GrammyError } from "grammy"
import { loadConfig, type Config } from "./config.ts"
import { errorMessage } from "./opencode.ts"
import { checkServer, connectOpenCode, runEventLoop, type OpenCodeConnection } from "./opencode.ts"
import { TelegramRelay } from "./relay.ts"
import { ChatStateStore } from "./state.ts"

function fail(message: string, details?: string, hint?: string): never {
  console.error(`\n❌ ${message}`)
  if (details) console.error(`   ${details}`)
  if (hint) console.error(`   💡 ${hint}`)
  console.error("")
  process.exit(1)
}

function describeTelegramError(err: unknown): string {
  if (err instanceof GrammyError) {
    return `${err.description} (${err.error_code}${err.method ? `, ${err.method}` : ""})`
  }
  return errorMessage(err)
}

async function main(): Promise<void> {
  // 1. Configuration ---------------------------------------------------------
  let config: Config
  try {
    config = loadConfig()
  } catch (err) {
    fail(
      "إعدادات البوت غير مكتملة.",
      errorMessage(err),
      "انسخ الملف .env.example إلى .env ثم ضع رمز البوت من @BotFather في BOT_TOKEN.",
    )
  }

  try {
    fs.mkdirSync(config.directory, { recursive: true })
  } catch (err) {
    fail(
      `تعذّر إنشاء مجلد العمل: ${config.directory}`,
      errorMessage(err),
      "عدّل OPENCODE_DIRECTORY في ملف .env إلى مسار قابل للكتابة.",
    )
  }

  console.log("🚀 تشغيل جسر OpenCode × تيليجرام…")
  console.log(`📁 مجلد العمل: ${config.directory}`)
  console.log(`💾 ملف الحالة: ${config.stateFile}`)
  if (config.allowedUserIds.size > 0) {
    console.log(`🔐 المستخدمون المسموحون: ${config.allowedUserIds.size} معرّفًا`)
  } else {
    console.warn(
      "⚠️ تحذير أمني: ALLOWED_TELEGRAM_IDS فارغ، لذا يمكن لأي مستخدم يعرف اسم البوت استخدامه والوصول إلى OpenCode على هذا الجهاز. يُنصح بتحديد معرّفاتك في .env.",
    )
  }

  // 2. OpenCode connection ---------------------------------------------------
  let connection: OpenCodeConnection
  try {
    connection = await connectOpenCode(config)
  } catch (err) {
    fail(
      "تعذّر الاتصال بخادم OpenCode.",
      errorMessage(err),
      "تأكد من أن خدمة OpenCode المحلية تعمل، أو اضبط OPENCODE_URL وبيانات الدخول في .env.",
    )
  }

  let serverVersion: string
  try {
    serverVersion = await checkServer(connection.client)
  } catch (err) {
    fail(
      `خادم OpenCode لا يستجيب على ${connection.baseUrl}.`,
      errorMessage(err),
      "تحقّق من عنوان OPENCODE_URL وبيانات الدخول (OPENCODE_SERVER_USERNAME / OPENCODE_SERVER_PASSWORD).",
    )
  }
  console.log(`🔗 متصل بـ OpenCode على ${connection.baseUrl} (الإصدار ${serverVersion})`)

  // 3. State and relay -------------------------------------------------------
  const state = new ChatStateStore(config.stateFile)
  const relay = new TelegramRelay({
    config,
    client: connection.client,
    state,
    baseUrl: connection.baseUrl,
    serverVersion,
  })

  try {
    await relay.init()
  } catch (err) {
    const detail = describeTelegramError(err)
    const unauthorized = err instanceof GrammyError && err.error_code === 401
    fail(
      "تعذّر تهيئة بوت تيليجرام.",
      detail,
      unauthorized
        ? "رمز BOT_TOKEN غير صحيح أو منتهي الصلاحية. انسخ الرمز الجديد من @BotFather إلى ملف .env."
        : "تحقّق من اتصالك بالإنترنت ورمز BOT_TOKEN ثم أعد المحاولة.",
    )
  }

  // 4. Background event stream + Telegram long polling -----------------------
  const abort = new AbortController()
  relay.startEventLoop((r) =>
    runEventLoop(connection.client, {
      onEvent: (event) => r.handleEvent(event),
      onStatus: (connected) => r.setConnectionState(connected),
      signal: abort.signal,
    }),
  )

  let signalCount = 0
  const onSignal = (signal: NodeJS.Signals): void => {
    signalCount += 1
    if (signalCount > 1) {
      console.warn("\n👋 إيقاف فوري…")
      process.exit(1)
    }
    console.log(`\n⏹️ استلمت إشارة ${signal}؛ جارٍ الإيقاف بهدوء…`)
    abort.abort()
    relay
      .stop()
      .catch((err) => console.error(`[bot] خطأ أثناء الإيقاف: ${errorMessage(err)}`))
      .finally(() => process.exit(0))
  }
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)

  console.log("📡 جارٍ بدء استقبال رسائل تيليجرام…")
  try {
    await relay.run()
  } catch (err) {
    if (signalCount === 0) {
      console.error(`\n❌ توقّف استقبال الرسائل من تيليجرام: ${describeTelegramError(err)}`)
      abort.abort()
      await relay.stop().catch(() => undefined)
      process.exit(1)
    }
  }
}

main().catch((err) => {
  console.error(`\n❌ خطأ غير متوقع: ${errorMessage(err)}`)
  process.exit(1)
})
