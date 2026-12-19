/** Arabic copy for the Telegram interface. All strings sent with parse_mode=HTML are escaped here. */

export const COMMANDS = [
  { command: "start", description: "بدء الاستخدام" },
  { command: "help", description: "عرض الأوامر والمساعدة" },
  { command: "new", description: "بدء محادثة جديدة" },
  { command: "stop", description: "إيقاف التنفيذ الحالي وإلغاء المنتظر" },
  { command: "status", description: "حالة الاتصال والجلسة الحالية" },
  { command: "model", description: "عرض النماذج المتاحة وتغييرها" },
  { command: "agent", description: "عرض الوكلاء المتاحين وتغييرهم" },
] as const

export function welcomeText(maxQueue: number): string {
  return [
    "👋 <b>أهلًا بك!</b>",
    "",
    "أنا جسر بينك وبين <b>OpenCode</b>: أرسل أي رسالة نصية وسأمرّرها إلى الوكيل، ثم أعرض لك الرد هنا أثناء توليده.",
    "",
    "<b>الأوامر المتاحة:</b>",
    "/new — بدء محادثة جديدة (جلسة جديدة)",
    "/stop — إيقاف الطلب الجاري وإلغاء المنتظر",
    "/status — عرض حالة الاتصال والجلسة الحالية",
    "/model — عرض النماذج المتاحة وتغييرها",
    "/agent — عرض الوكلاء المتاحين وتغييرهم",
    "/help — عرض هذه المساعدة",
    "",
    "<b>ملاحظات:</b>",
    `• تُحفظ متابعة المحادثة تلقائيًا في نفس الجلسة حتى تستخدم /new.`,
    `• يمكنك إرسال عدة رسائل أثناء التنفيذ؛ ستُنفَّذ بالترتيب (بحد أقصى ${maxQueue} رسائل في الانتظار).`,
    "• عند طلب OpenCode صلاحية لتنفيذ أداة ستظهر لك أزرار للسماح أو الرفض.",
  ].join("\n")
}

export const UNKNOWN_COMMAND_TEXT = "❓ أمر غير معروف. اكتب /help لعرض الأوامر المتاحة."
export const DENIED_TEXT = "⛔ عذرًا، هذا البوت خاص ولا يُسمح لك باستخدامه."
export const TEXT_ONLY_TEXT = "📝 أرسل رسالة نصية فقط؛ الوسائط غير مدعومة حاليًا."

export const PLACEHOLDER_TEXT = "⏳ جارٍ التفكير…"

export function queueFullText(max: number): string {
  return `⚠️ قائمة الانتظار ممتلئة (الحد الأقصى ${max} رسائل). انتظر انتهاء الطلبات الحالية أو استخدم /stop.`
}

export function queuedText(position: number): string {
  return `⏳ تمت إضافة طلبك إلى الانتظار (الترتيب ${position}).`
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds} ث`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return `${minutes} د ${seconds} ث`
  const hours = Math.floor(minutes / 60)
  return `${hours} س ${minutes % 60} د`
}
