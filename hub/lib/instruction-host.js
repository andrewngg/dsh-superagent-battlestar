'use strict';

/**
 * 指令主机识别：判断一条任务指令是不是「电脑侧操作」。
 *
 * 背景：手机（Mika）只能执行手机 App 上的操作，不能跑 python/adb/Windows 脚本。
 * 大脑曾把「执行 python applier.py --help」「adb devices」这类诊断/准备工作派给
 * Mika 手机，导致任务必然失败。Hub 创建任务时用这里的判定兜底：电脑侧指令一律
 * 不派给手机设备，改派母机（本机）。
 *
 * 但「提到 Windows 路径」不等于「电脑侧命令」：手机任务经常带一个简历/附件路径
 * （例如「用 Mika 手机投 Jobstreet，resume.pdf 路径 C:\Users\me\Downloads\resume.pdf」），
 * 设备代理会自动把该文件 adb push 到手机 Download 并改写指令，这类任务必须留在手机上。
 * 所以这里把「路径特征」和「命令特征」分开：host-guard 只有命中命令特征时改派母机。
 */

/** 电脑侧「路径」特征：只表示提到了 Windows 路径，不代表一定是电脑命令。 */
const PC_PATH_MARKERS = [
  [/[A-Za-z]:\\/, 'Windows 路径'],
];

/** 电脑侧「命令」特征：这些才是真正只能在电脑上执行的命令。 */
const PC_COMMAND_MARKERS = [
  [/\badb(?:\.exe)?\b/i, 'adb 命令'],
  // 只有「执行/运行/跑 + python」这种命令语境才算电脑侧；单独出现 Python 可能是
  // 招聘岗位关键词（例如「搜索 Python 职位」），不能据此把手机投递任务改派母机。
  [/(?:执行|运行|跑|run|execute)[^。；;！!\n]{0,16}(?:python3?|py)(?![A-Za-z])/i, 'python 命令'],
  [/\badb(?:\.exe)?\s+(?:devices|shell|push|pull|connect|disconnect|start-server|kill-server|install|uninstall|logcat|forward|reverse|wait-for-device|tcpip|reboot|get-state)\b/i, 'adb 命令'],
  [/\bpython(?:3(?:\.\d+)?)?\s+(?:-c\b|--version\b|-V\b|[^\s]+\.py\b)/i, 'python 命令'],
  [/\bpy\s+-3\s+/i, 'python 命令'],
  [/[^\s"'`]+\.py\b/i, '.py 脚本'],
  [/\bpowershell(?:\.exe)?\b/i, 'PowerShell'],
  [/\bcmd(?:\.exe)?\s+\/c\b/i, 'cmd 命令'],
  [/\bnode(?:\.exe)?\s+[^\s]*(?:scripts?|device-agent|hub)[\\/]/i, 'node 脚本'],
  [/\.(?:exe|ps1|bat|cmd)\b/i, '可执行脚本'],
  [/(?:在|由|用|让|到)?母机[^。；;！!\n]{0,24}?(?:执行|运行|跑|检查|处理|修复|完成)/, '母机侧操作'],
];

/** 按优先级排列的电脑侧特征：路径优先（保持原有事件文案）。 */
const PC_ONLY_MARKERS = [...PC_PATH_MARKERS, ...PC_COMMAND_MARKERS];

/** 指令里指向电脑本地文件的路径（设备代理会推到手机 Download 并改写）。 */
const INSTRUCTION_FILE_REF_RE =
  /[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\)*[^\\/:*?"<>|\r\n]+\.(?:pdf|docx?|xlsx?|pptx?|txt|csv|png|jpe?g|zip)\b/gi;
const INSTRUCTION_FILE_REF_TEST = new RegExp(INSTRUCTION_FILE_REF_RE.source, 'i');

/**
 * 判断指令是否只能在电脑/母机上执行。
 * @param {string} instruction
 * @returns {boolean}
 */
function looksLikePcOnlyInstruction(instruction) {
  return pcOnlyReason(instruction) !== null;
}

/**
 * 返回命中的电脑侧特征（用于事件说明），未命中返回 null。
 * @param {string} instruction
 * @returns {string|null}
 */
function pcOnlyReason(instruction) {
  const text = String(instruction || '');
  if (!text.trim()) return null;
  for (const [pattern, reason] of PC_ONLY_MARKERS) {
    if (pattern.test(text)) return reason;
  }
  return null;
}

/**
 * 只检查「电脑侧命令」特征，忽略单纯的 Windows 路径。
 * 用于判断一条带文件路径的手机任务是否其实只是要投递/读取该文件。
 * @param {string} instruction
 * @returns {string|null}
 */
function pcOnlyCommandReason(instruction) {
  const text = String(instruction || '');
  if (!text.trim()) return null;
  for (const [pattern, reason] of PC_COMMAND_MARKERS) {
    if (pattern.test(text)) return reason;
  }
  return null;
}

/**
 * 指令中是否引用了电脑本地文件（会被设备代理推送并改写路径）。
 * @param {string} instruction
 * @returns {boolean}
 */
function hasInstructionFileReference(instruction) {
  const text = String(instruction || '');
  if (!text.trim()) return false;
  return INSTRUCTION_FILE_REF_TEST.test(text);
}

module.exports = {
  PC_PATH_MARKERS,
  PC_COMMAND_MARKERS,
  PC_ONLY_MARKERS,
  INSTRUCTION_FILE_REF_RE,
  looksLikePcOnlyInstruction,
  pcOnlyReason,
  pcOnlyCommandReason,
  hasInstructionFileReference,
};
