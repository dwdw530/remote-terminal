import { getSettings } from './store/settings'

/**
 * Main-process user-facing message localization.
 * Call sites keep a single canonical Chinese message; when the UI language is
 * English, `tr()` maps it through this dictionary (exact match first, then
 * pattern rules for interpolated messages).
 */
const EN: Record<string, string> = {
  '快速查找': 'Quick find',
  '退出确认': 'Confirm exit',
  '退出将中断以下任务：': 'The following tasks will be interrupted on exit:',
  '返回处理': 'Go back and handle',
  '仍然退出': 'Exit anyway',
  '退出后远端进程不一定停止，请确认。': 'Remote processes may keep running after exit; please confirm.',
  '活跃 SSH 连接：{count}': 'Active SSH connections: {count}',
  '进行中的 SFTP 传输：{count}': 'Active SFTP transfers: {count}',
  '运行中的 Exec 任务：{count}': 'Running Exec tasks: {count}',
  '运行中的端口转发：{count}': 'Active port forwards: {count}',
  '运行中的 AI 任务：{count}': 'Running AI tasks: {count}',
  '待审批的 AI 操作：{count}': 'Pending AI approvals: {count}',
  '未保存的远程文件编辑': 'Unsaved remote file edits',
  '无效的界面状态参数': 'Invalid UI state parameters',
  '无效的关闭影响查询参数': 'Invalid close impact query parameters',
  '无效的 MCP 服务开关设置': 'Invalid MCP enable setting',
  'MCP 监听端口必须在 1024-65535 之间': 'MCP port must be between 1024 and 65535',
  '无效的 MCP 配置参数': 'Invalid MCP configuration parameters',
  '无效的 MCP 授权参数': 'Invalid MCP grant parameters',
  '缺少会话 ID': 'Missing session ID',
  '无效的书签参数': 'Invalid bookmark settings',
  '无效的书签打开参数': 'Invalid bookmark request',
  '无效的书签 ID': 'Invalid bookmark ID',
  '书签名称不能为空': 'Enter a bookmark name.',
  '书签名称不能包含控制字符': 'Bookmark names cannot contain control characters.',
  '只有 SSH 会话可以保存目录书签': 'Only SSH sessions support directory bookmarks.',
  '书签不存在或不属于该会话': 'This bookmark is missing or belongs to a different session.',
  '书签不存在或已移除': 'This bookmark no longer exists.',
  '书签版本无效，请刷新列表后重试': 'Invalid bookmark version. Refresh the list and try again.',
  '书签已更新，请刷新列表后重试': 'This bookmark changed. Refresh the list and try again.',
  '会话不存在或已删除': 'This session no longer exists.',
  '该会话已不是 SSH 会话，无法打开书签': 'This session no longer supports SSH bookmarks.',
  '会话正在连接，请稍后再打开书签': 'Wait for the SSH connection before opening this bookmark.',
  '目标已变更，请重新选择目录并重新绑定': 'The target changed. Browse the new folder and rebind this bookmark.',
  '目标已变更，请重新选择目录': 'The target changed. Select the folder again.',
  '请先在当前连接中成功浏览该远端目录，再重新绑定书签': 'Browse this remote folder on the current connection before rebinding the bookmark.',
  '会话目标已变化，未切换目录': 'The session target changed. Folders unchanged.',
  '连接已断开，未切换目录。重新连接后请再次打开书签': 'Connection lost. Folders unchanged. Reconnect and open the bookmark again.',
  '会话尚未连接，无法读取目录': 'Connect the session to read folders.',
  '读取目录超时': 'The folder took too long to load',
  '本地无法打开 {path}：{reason}。两个文件栏均保留在原位置。': 'Could not open local folder {path} ({reason}). Both folders are unchanged.',
  '远端无法打开 {path}：{reason}。两个文件栏均保留在原位置。': 'Could not open remote folder {path} ({reason}). Both folders are unchanged.',
  '远端路径不能包含控制字符': 'Remote paths cannot contain control characters.',
  '远端路径不能为空': 'Enter a remote path.',
  '远端路径过长': 'Remote path too long',
  '远端路径必须是绝对路径': 'Use an absolute remote path.',
  '无效的本地路径': 'Invalid local path',
  '本地路径不能包含控制字符': 'Local paths cannot contain control characters.',
  '本地路径过长': 'Local path too long',
  '本地配对暂只支持盘符绝对路径，不支持网络共享或设备路径': 'Pairing requires an absolute drive path. Network shares and device paths are unsupported.',
  '本地路径必须是带盘符的绝对路径，例如 D:\\work\\site': 'Use an absolute drive path such as D:\\work\\site.',
  '无效的 MCP 授权开关': 'Invalid MCP grant toggle',
  '只有 SSH 会话可以授权 MCP 访问': 'Only SSH sessions can be granted MCP access',
  'MCP 授权有效期必须在 1-525600 分钟之间': 'MCP grant TTL must be between 1 and 525600 minutes',
  'MCP 数据库尚未初始化': 'MCP database is not initialized',
  '系统加密不可用，无法管理 MCP Token': 'System encryption is unavailable; cannot manage MCP token',
  '无法解密 MCP Token，请重新生成': 'Failed to decrypt MCP token; regenerate it',
  '无效的 MCP 监听端口': 'Invalid MCP listen port',
  'MCP 并发调用达到上限，请稍后重试': 'MCP concurrency limit reached; retry later',
  '只读端口转发查询': 'Read-only port forward query',
  '无法获取当前会话的网络上下文': 'Unable to get network context for this session',
  '无法获取当前会话的端口转发信息': 'Unable to get port forwarding info for this session',
  '该会话的 MCP 授权已过期，请重新授权': 'The MCP grant for this session has expired; grant it again',
  '该会话未获得 MCP 访问授权': 'This session is not granted MCP access',
  '会话当前未连接，MCP 不会自动发起 SSH 连接': 'Session is not connected; MCP will not initiate an SSH connection automatically',
  '已关闭对话历史保存，无法继续该历史对话': 'History saving is off; cannot continue this historical conversation',
  '附件与输入内容超出当前 Provider 的上下文预算，请删除或缩小附件后重试':
    'Attachments and input exceed the current Provider context budget; remove or shrink attachments and retry',
  '目标对话不存在或不属于当前主机，请重新选择': 'The target conversation does not exist or does not belong to the current host; select again',
  '无效的工作区恢复设置': 'Invalid workspace restore setting',
  '无法可靠比较远端文件，已阻止从预览直接覆盖，请使用人工处理入口':
    'Unable to reliably compare the remote file; direct overwrite from the preview is blocked. Use the manual handling entry.',
  '敏感文件原文未读取，已阻止从预览直接覆盖，请使用人工处理入口':
    'The original sensitive file was not read; direct overwrite from the preview is blocked. Use the manual handling entry.',
  '远端写入目标已变化，已取消写入': 'The remote write target changed; write cancelled',
  '远端文件在提交前已被删除，已取消写入': 'The remote file was deleted before submit; write cancelled',
  '远端文件在提交前已出现，已取消写入': 'The remote file appeared before submit; write cancelled',
  '远端文件在提交前已变化，已取消写入': 'The remote file changed before submit; write cancelled',
  '远端文件状态无法确认，已取消写入': 'Unable to confirm the remote file state; write cancelled',
  '审批已失效：远端文件在审批期间已变化，已取消写入':
    'Approval expired: the remote file changed while awaiting approval; write cancelled',
  // AI provider / llm
  '请求已取消': 'Request cancelled',
  '连接成功，模型已响应': 'Connected: model responded',
  '接口返回格式缺少 choices': 'Response is missing choices',
  'Base URL 不能为空': 'Base URL cannot be empty',
  'Base URL 格式无效': 'Invalid Base URL',
  'Base URL 必须使用 https://（仅允许本机 http://localhost 调试）':
    'Base URL must use https:// (http://localhost is allowed for local debugging only)',
  'Base URL 不允许包含凭据': 'Base URL must not contain credentials',
  '无效的 Provider 参数': 'Invalid provider parameters',
  '无效的 API 协议': 'Invalid API protocol',
  '自定义请求头必须为对象': 'Custom headers must be an object',
  '自定义请求头数量过多': 'Too many custom headers',
  '无效的请求头名称': 'Invalid header name',
  '无效的请求头值': 'Invalid header value',
  '无效的代理模式': 'Invalid proxy mode',
  '自定义代理地址不能为空': 'Custom proxy URL is required',
  '代理地址格式无效': 'Invalid proxy URL',
  '代理地址必须使用 http/https/socks5/socks5h 协议':
    'Proxy URL must use http, https, socks5 or socks5h',
  '代理地址过长': 'Proxy URL is too long',
  '代理地址包含非法字符': 'Proxy URL contains illegal characters',
  '代理地址不允许包含凭据': 'Proxy URL must not contain credentials',
  '无效的 AI 对话历史保存设置': 'Invalid AI history save setting',
  '缺少对话 ID': 'Missing conversation ID',
  '无效的对话参数': 'Invalid conversation parameters',
  '只读服务器监控快照': 'Read-only server monitoring snapshot',
  '监控快照工具不可用': 'Monitor snapshot tool unavailable',
  '无法获取监控快照': 'Failed to get monitor snapshot',
  'OpenAI Responses 请求失败': 'OpenAI Responses request failed',
  '模型接口返回错误': 'Model endpoint returned an error',
  'Provider 名称不能为空': 'Provider name cannot be empty',
  'Provider 名称过长': 'Provider name is too long',
  '模型名称不能为空': 'Model name cannot be empty',
  '上下文长度必须在 4096-2000000 之间': 'Context length must be between 4096 and 2000000',
  'Provider 不存在': 'Provider not found',
  '保存 Provider 失败': 'Failed to save provider',
  '无效的 Provider ID': 'Invalid provider ID',

  // Risk reasons
  '递归/强制删除命令 (rm -rf)': 'Recursive/forced delete command (rm -rf)',
  '磁盘或裸设备写入命令': 'Disk or raw device write command',
  '主机电源/重启命令': 'Host power/reboot command',
  '可能断开当前连接或停止关键服务': 'May drop the current connection or stop critical services',
  '下载内容直接通过 shell 执行': 'Downloaded content piped directly into a shell',
  '递归修改权限或属主': 'Recursive permission or ownership change',
  '需要提权执行 (sudo)': 'Requires privilege escalation (sudo)',
  '系统账户管理命令': 'System account management command',
  '文件系统写操作': 'File system write operation',
  '包管理写操作': 'Package manager write operation',
  '服务状态变更': 'Service state change',
  '防火墙规则修改': 'Firewall rule change',
  '终止进程': 'Terminate process',
  '输出重定向会写入文件': 'Output redirection writes a file',
  '输入重定向需要人工确认': 'Input redirection requires confirmation',
  '后台运行或写入 nohup.out 需人工确认':
    'Background execution or writing nohup.out requires confirmation',
  '不支持直接读写符号链接，请使用目标真实路径':
    'Reading or writing symlinks directly is not supported; use the real target path instead',
  'SFTP 路径请使用绝对路径，不支持未展开的 ~':
    'SFTP paths must be absolute; unexpanded ~ is not supported',
  '文件截断或块设备写入': 'File truncation or block device write',
  '空命令': 'Empty command',
  '只读诊断命令': 'Read-only diagnostic command',
  '未识别的命令，按写操作处理': 'Unrecognized command, treated as a write operation',
  '只读或交互类工具': 'Read-only or interactive tool',
  '未知工具': 'Unknown tool',
  '包含命令替换等危险结构，需人工确认': 'Contains dangerous shell structure (command substitution); confirmation required',
  '多行命令需要人工确认': 'Multiline command requires confirmation',
  '进程替换需要人工确认': 'Process substitution requires confirmation',
  '包含子 shell 或命令组，需人工确认': 'Subshell or command group requires confirmation',
  '后台运行需要人工确认': 'Background execution requires confirmation',
  '解释器或动态执行需人工确认': 'Interpreter or dynamic execution requires confirmation',
  '命令参数存在风险，需人工确认': 'Command arguments are risky; confirmation required',
  '环境变量转储命令需要审批': 'Dumping environment variables requires approval',
  '交互式程序需要人工确认': 'Interactive program requires confirmation',
  '网络配置变更': 'Network configuration change',
  '命令引号未闭合，需人工确认': 'Unclosed quote in command; confirmation required',
  '命令涉及敏感凭据路径，需人工确认': 'Command references a sensitive credential path; confirmation required',
  '敏感凭据文件读取需用户二次确认': 'Reading sensitive credential files requires explicit second confirmation',
  '审批参数指纹不匹配，请重新确认': 'Approval argument fingerprint mismatch; please confirm again',
  'SSH 连接状态已变更，已取消执行已审批操作': 'SSH connection state changed; the approved action was cancelled',
  'SSH 连接已断开，请先重新连接会话': 'SSH connection lost; reconnect the session first',
  '“只分析不执行”模式下禁止执行该工具': 'This tool is disabled in analyze-only mode',
  '高危操作需逐条确认': 'High-risk operations require individual confirmation',
  '写操作或状态变更需确认': 'Write operations or state changes require confirmation',
  '只读操作自动执行': 'Read-only operations run automatically',
  '文件写入操作': 'File write operation',
  '写文件操作需确认': 'File write requires confirmation',
  '目标文件已存在': 'Target file already exists',
  'output_id 不能为空': 'output_id cannot be empty',
  'output_id 不存在或已过期，请重新执行对应命令获取分页输出':
    'output_id does not exist or has expired; re-run the command to get paginated output',
  '“只分析不执行”模式下不允许向用户提问': 'ask_user is not allowed in analyze-only mode',
  '当前账号没有权限访问该路径；检查文件属主/权限，或改用可写的目录（如用户主目录）。':
    'The current account lacks permission for this path; check ownership/permissions or use a writable directory (e.g. the home directory).',
  '路径可能写错或文件尚未创建；先用 list_dir 查看父目录确认实际名称。':
    'The path may be wrong or the file does not exist yet; use list_dir on the parent directory to confirm the real name.',
  '目标路径不存在；先用 list_dir 或 exec_command ls 确认路径。':
    'Target path does not exist; confirm it first with list_dir or exec_command ls.',
  'SSH 连接已断开，请让用户重新连接会话后再试；不要自动重试有副作用的操作。':
    'The SSH connection dropped; ask the user to reconnect before retrying and do not automatically retry side-effecting operations.',
  '命令执行超过超时时间；可缩小目标范围或单独增加 timeoutMs 后重试只读命令。':
    'The command exceeded its timeout; narrow the scope or raise timeoutMs and retry a read-only command.',
  '文件过大；改用 exec_command 的 head/tail/grep 局部查看，避免整文件读取。':
    'The file is too large; inspect it partially with head/tail/grep via exec_command instead of reading it whole.',
  '工具参数不是合法 JSON；重新生成调用并确保 arguments 是完整合法的 JSON 对象。':
    'Tool arguments are not valid JSON; regenerate the call with a complete JSON object as arguments.',
  '只使用工具列表中已定义的名称，不要编造工具。':
    'Only use tool names defined in the tool list; never invent tools.',
  '目标已存在；若确实要覆盖，去掉 create_only 再发起新的写入调用（仍需用户审批）。':
    'Target already exists; to overwrite it, call write_file again without create_only (still requires approval).',
  '命令以非零退出码结束；检查 stderr 内容并调整命令参数。':
    'The command exited non-zero; inspect stderr and adjust the command.',
  '命令以非零退出码结束；检查是否缺少参数、路径或权限。':
    'The command exited non-zero; check for missing arguments, paths or permissions.',
  '确保 arguments 是完整合法的 JSON 对象后重试。':
    'Retry after ensuring arguments is a complete, valid JSON object.',
  '关闭“只分析不执行”开关后再重试，或只基于只读信息回答。':
    'Turn off "Analyze only" and retry, or answer using read-only information only.',
  '未找到目标会话，可能已被删除；请让用户确认会话后重试。':
    'Target session not found (it may have been deleted); confirm with the user and retry.',
  '会话不存在': 'Session not found',
  '敏感路径写入需要用户二次确认': 'Writes to sensitive paths require explicit second confirmation',
  '未找到目标会话': 'Target session not found',
  '显示主窗口': 'Show main window',
  '关闭主窗口': 'Close window',
  '关闭窗口时希望如何处理？': 'What should happen when the window is closed?',
  '选择“最小化到托盘”会在后台保留 SSH 连接与正在运行的任务；选择“退出程序”会结束所有连接。':
    'Minimizing to tray keeps SSH connections and running tasks in the background; exiting ends all connections.',
  '最小化到托盘': 'Minimize to tray',
  '退出程序': 'Exit',
  '取消': 'Cancel',
  '记住我的选择': 'Remember my choice',
  '文件': 'File',
  '新建会话': 'New Session',
  '设置': 'Settings',
  '编辑': 'Edit',
  '撤销': 'Undo',
  '重做': 'Redo',
  '剪切': 'Cut',
  '复制': 'Copy',
  '粘贴': 'Paste',
  '全选': 'Select All',
  '视图': 'View',
  '重新加载': 'Reload',
  '强制重新加载': 'Force Reload',
  '开发者工具': 'Toggle Developer Tools',
  '实际大小': 'Actual Size',
  '放大': 'Zoom In',
  '缩小': 'Zoom Out',
  '全屏': 'Toggle Full Screen',
  '窗口': 'Window',
  '最小化': 'Minimize',
  '关闭窗口': 'Close Window',
  '退出': 'Exit',
  '运行结束': 'Run finished',
  '对话历史已清空': 'Chat history cleared',
  '已保存': 'Saved',

  // Agent runner
  '应用重启导致运行中断': 'Interrupted by application restart',
  'SSH 连接已断开，运行已中止': 'SSH connection lost, run aborted',
  '请选择 AI Provider': 'Please select an AI provider',
  '请输入要发送的内容': 'Please enter a prompt',
  '输入内容过长': 'Prompt is too long',
  '该会话已有 Agent 运行中的任务，请等待完成或先停止':
    'This session already has an active agent run; wait for it to finish or stop it first',
  '无效的审批请求 ID': 'Invalid approval request ID',
  '无效的审批决定': 'Invalid approval decision',
  '无效的提问请求 ID': 'Invalid question request ID',
  '无效的运行 ID': 'Invalid run ID',
  '用户已停止本次运行': 'Stopped by user',
  '会话已删除或断开': 'Session deleted or disconnected',
  '应用退出，运行已中断': 'Application exited, run interrupted',
  '运行超过 5 分钟上限，已自动停止': 'Run exceeded the 5-minute limit and was stopped',
  '已取消': 'Cancelled',
  '参数必须是 JSON 对象': 'Arguments must be a JSON object',
  '工具参数不是合法 JSON': 'Tool arguments are not valid JSON',
  '“只分析不执行”模式已关闭工具执行': 'Tool execution is disabled in analyze-only mode',
  '只分析不执行模式拒绝': 'Rejected by analyze-only mode',
  '该工具已被“只分析不执行”模式关闭，请只根据已有信息分析。':
    'This tool is disabled in analyze-only mode; analyze using the information you already have.',
  '运行已取消': 'Run cancelled',
  '用户拒绝了该操作': 'Rejected by user',
  '用户拒绝审批': 'Approval rejected by user',
  '用户拒绝了该工具调用，未执行。': 'The user rejected this tool call; it was not executed.',
  '（无输出）': '(no output)',
  '通过': 'Approved',

  // Tools
  '命令不能为空': 'command cannot be empty',
  'command 不能为空': 'command cannot be empty',
  'path 不能为空': 'path cannot be empty',
  'question 不能为空': 'question cannot be empty',
  'steps 必须是数组': 'steps must be an array',
  'command 过长': 'command is too long',
  '文件不存在': 'File not found',
  '只能读取普通文件': 'Only regular files can be read',
  '只能写入普通文件': 'Only regular files can be written',
  '当前会话没有可读取的交互式终端输出': 'No interactive terminal output available for this session',
  '（空目录）': '(empty directory)',
  '（终端输出为空）': '(terminal output is empty)',
  '命令已取消': 'Command cancelled',
  '[命令超时]': '[command timed out]',
  '[输出已截断]': '[output truncated]',
  '用户回答：': 'User answer: ',

  // IPC validation
  '无效的执行参数': 'Invalid exec parameters',
  '超时时间必须在 1-600000 毫秒之间': 'Timeout must be between 1 and 600000 ms',
  '输出上限必须在 1024-16777216 字节之间': 'Output limit must be between 1024 and 16777216 bytes',
  '无效的终端参数': 'Invalid terminal parameters',
  '终端列数必须在 2-500 之间': 'Terminal columns must be between 2 and 500',
  '终端行数必须在 1-200 之间': 'Terminal rows must be between 1 and 200',
  '无效的冲突处理策略': 'Invalid conflict policy',
  '无效的文件列表参数': 'Invalid listing parameters',
  '无效的上传参数': 'Invalid upload parameters',
  '缺少远端目录': 'Missing remote directory',
  '缺少本地文件路径': 'Missing local file paths',
  '请选择要上传的本地文件或目录': 'Select local files or folders to upload',
  '单次上传文件数量过多': 'Too many files in one upload',
  '无效的下载参数': 'Invalid download parameters',
  '缺少本地目录': 'Missing local directory',
  '缺少远端文件路径': 'Missing remote file paths',
  '请选择要下载的远端文件或目录': 'Select remote files or folders to download',
  '单次下载文件数量过多': 'Too many files in one download',
  '无效的新建目录参数': 'Invalid mkdir parameters',
  '目录名不能为空': 'Directory name cannot be empty',
  '目录名过长': 'Directory name is too long',
  '无效的重命名参数': 'Invalid rename parameters',
  '缺少远端路径': 'Missing remote path',
  '新名称不能为空': 'New name cannot be empty',
  '名称过长': 'Name is too long',
  '无效的删除参数': 'Invalid delete parameters',
  '请选择要删除的文件或目录': 'Select files or folders to delete',
  '单次删除数量过多': 'Too many items in one delete',
  '无效的读取参数': 'Invalid read parameters',
  '无效的保存参数': 'Invalid save parameters',
  '缺少文件内容': 'Missing file content',
  '文件内容过大': 'File content is too large',
  '无效的编码': 'Invalid encoding',
  '无效的换行符': 'Invalid line ending',
  '无效的文件大小': 'Invalid file size',
  '无效的修改时间': 'Invalid modification time',
  '无效的文件选择参数': 'Invalid file picker parameters',
  '无效的指纹确认参数': 'Invalid host key confirmation parameters',
  '无效的尺寸调整参数': 'Invalid resize parameters',
  '缺少终端 ID': 'Missing terminal ID',
  '无效的终端 ID': 'Invalid terminal ID',
  '无效的缓冲读取参数': 'Invalid buffer read parameters',
  '无效的冲突响应参数': 'Invalid conflict response parameters',
  '缺少冲突请求 ID': 'Missing conflict request ID',
  '无效的冲突处理动作': 'Invalid conflict action',
  '无效的连接测试参数': 'Invalid connection test parameters',
  '无效的 Agent 请求': 'Invalid agent request',
  '请选择目标会话': 'Please select a target session',
  '无效的审批响应': 'Invalid approval response',
  '无效的提问响应': 'Invalid question response',
  '拒绝来自未知来源的 IPC 调用': 'Rejected IPC call from an untrusted sender',
  '未知错误': 'Unknown error',
  '无效的设置参数': 'Invalid settings payload',
  '无效的语言设置': 'Invalid language setting',
  '无效的关闭行为设置': 'Invalid close behavior setting',
  '界面文字大小必须是 12-18 之间的整数': 'Interface text size must be an integer between 12 and 18',
  '终端字号必须在 10-24 之间，步进为 0.5': 'Terminal font size must be between 10 and 24 in steps of 0.5',
  '终端行高必须在 1.0-1.8 之间，步进为 0.01': 'Terminal line height must be between 1.0 and 1.8 in steps of 0.01',
  '无效的终端字体设置': 'Invalid terminal font setting',
  '无效的主题模式设置': 'Invalid theme mode setting',
  '无效的界面密度设置': 'Invalid interface density setting',
  '无效的自动检查更新设置': 'Invalid automatic update check setting',
  '无效的自动下载更新设置': 'Invalid automatic update download setting',
  '无效的忽略版本设置': 'Invalid ignored update version setting',
  '无效的终端日志开关设置': 'Invalid terminal log toggle setting',
  '无效的日志 ANSI 剥离设置': 'Invalid log ANSI stripping setting',
  '无效的日志目录设置': 'Invalid log directory setting',
  '无效的快捷命令参数': 'Invalid quick command payload',
  '无效的快捷命令 ID': 'Invalid quick command ID',
  '快捷命令名称过长': 'Quick command name is too long',
  '无效的分组名称': 'Invalid group name',
  '分组名称过长': 'Group name is too long',
  '命令过长': 'Command is too long',
  '无效的自动回车设置': 'Invalid auto-enter setting',
  '无效的排序值': 'Invalid sort order',
  '快捷命令不存在': 'Quick command not found',
  '无效的历史查询参数': 'Invalid history query parameters',
  '无效的历史记录 ID': 'Invalid history entry ID',
  '终端不存在或已关闭': 'Terminal does not exist or is already closed',
  '无效的日志路径': 'Invalid log path',
  '日志文件不存在或未登记': 'Log file does not exist or is not registered',
  '选择终端日志目录': 'Choose terminal log directory',
  '缺少必填参数：': 'Missing required parameter: ',
  'Database not initialized': 'Database not initialized',

  // Auto update
  '检查更新…': 'Check for Updates…',
  '当前版本不支持自动更新': 'This edition does not support auto update',
  '当前版本不支持自动下载更新': 'This edition does not support automatic update downloads',
  '当前版本不支持自动安装更新': 'This edition does not support automatic update installation',
  '只能安装已下载完成的更新': 'Only a fully downloaded update can be installed',
  '请等待更新检查完成': 'Please wait for the update check to finish',
  '当前没有可下载的更新版本': 'There is no update available to download',
  '无效的版本号': 'Invalid version number',
  '无效的发布页链接': 'Invalid release page URL',
  '无效的监控订阅参数': 'Invalid monitor subscription parameters',
  '无效的订阅 ID': 'Invalid subscriber ID',
  '无效的监控会话参数': 'Invalid monitor session parameters',
  '采集超时': 'Collection timed out',
  '采集已取消': 'Collection cancelled',
  '探测输出格式无效': 'Invalid probe output format',
  '已断开该会话的 SSH 连接': 'SSH connection closed for this session',
  '尚未配置发布仓库': 'Release repository is not configured yet',
  '获取最新版本失败': 'Failed to fetch the latest version',
  '更新检查失败': 'Update check failed',
  '下载更新失败': 'Failed to download update',
  '重启安装失败': 'Failed to restart and install',
  '无效的安装确认请求': 'Invalid install confirmation request',
  '更新安装请求已失效，请重新点击安装':
    'The install request has expired; click install again',
  '无法确认安装风险，请稍后重试': 'Unable to check install risks; try again later',
  '数据库升级失败': 'Database upgrade failed',
  '无法读取数据库版本信息': 'Unable to read database version information',
  '数据库无法安全打开，程序已停止启动。':
    'The database cannot be opened safely; startup has stopped.',
  '请保留数据目录，不要删除数据库文件。':
    'Keep the data folder and do not delete the database file.',
  '无法获取最新版本': 'Failed to fetch the latest version',

  // RDP / security / sessions
  '无效的 RDP 参数': 'Invalid RDP parameters',
  '无效的 RDP 主机': 'Invalid RDP host',
  '无效的 RDP 端口': 'Invalid RDP port',
  '未找到系统远程桌面程序 mstsc.exe': 'System Remote Desktop (mstsc.exe) was not found',
  '系统加密不可用，无法保存密码': 'System encryption is unavailable; cannot store password',
  '系统加密不可用，无法读取密码': 'System encryption is unavailable; cannot read password',
  '无效的会话参数': 'Invalid session parameters',
  '名称不能为空': 'Name cannot be empty',
  '主机不能为空': 'Host cannot be empty',
  '端口必须在 1-65535 之间': 'Port must be between 1 and 65535',
  '私钥认证需要提供密钥路径': 'Key authentication requires a key path',
  '保存会话失败': 'Failed to save session',
  '无效的指纹请求 ID': 'Invalid host key request ID',
  '无效的确认结果': 'Invalid confirmation result',
  '指纹请求不存在或已处理': 'Host key request does not exist or was already handled',

  // SFTP
  '传输已取消': 'Transfer cancelled',
  '本地文件在传输期间被截断': 'Local file was truncated during transfer',
  '远端文件在传输期间被截断': 'Remote file was truncated during transfer',
  'SSH 连接已断开': 'SSH connection lost',
  '远端目标不是目录': 'Remote target is not a directory',
  '缺少本地目标目录': 'Missing local target directory',
  '本地目标不是目录': 'Local target is not a directory',
  '同名文件或目录已存在': 'A file or directory with the same name already exists',
  '源文件或目录不存在': 'Source file or directory does not exist',
  '目标名称已存在': 'Target name already exists',
  '不允许删除根目录': 'Deleting the root directory is not allowed',
  '只能编辑普通文件': 'Only regular files can be edited',
  '远端目标已存在同名目录': 'A directory with the same name already exists on the remote host',
  '无效的冲突请求 ID': 'Invalid conflict request ID',
  '无法找到可用的本地重命名目标': 'Could not find an available local rename target',
  '无法找到可用的远端重命名目标': 'Could not find an available remote rename target',
  '权限不足': 'Permission denied',
  '文件或目录不存在': 'File or directory does not exist',
  'SFTP 通道已断开': 'SFTP channel disconnected',
  '本地磁盘空间不足': 'Insufficient local disk space',
  '无效的传输 ID': 'Invalid transfer ID',
  '无效的远端路径': 'Invalid remote path',
  '无效的远端相对路径': 'Invalid remote relative path',
  '不允许使用绝对相对路径': 'Absolute paths are not allowed here',
  '远端路径越出目标根目录': 'Remote path escapes the target root directory',
  '无效的远端文件名': 'Invalid remote file name',
  '本地目标路径越出目标目录': 'Local target path escapes the target directory',
  '连接已关闭': 'Connection closed',
  '只有 SSH 会话可以建立 SSH 连接': 'Only SSH sessions can open SSH connections',
  'SSH 会话缺少用户名': 'SSH session is missing a username',
  'SSH 会话缺少私钥路径': 'SSH session is missing a key path',
  'SSH 会话缺少密码': 'SSH session is missing a password',
  '连接已断开': 'Connection closed',
  '执行任务 ID 已存在': 'Exec task ID already exists',
  '无效的执行任务 ID': 'Invalid exec task ID',
  '终端已关闭': 'Terminal closed',

  // M4-B: advanced networking & session transfer
  '只有 SSH 会话可以设置跳板机': 'Only SSH sessions can set a jump host',
  '无效的跳板机会话': 'Invalid jump host session',
  '跳板机配置存在循环引用': 'Jump host configuration contains a cycle',
  '跳板机必须为已存在的 SSH 会话': 'Jump host must be an existing SSH session',
  '跳板链层级不能超过 5 级': 'Jump chain depth cannot exceed 5 levels',
  '只有 SSH 会话可以配置代理': 'Only SSH sessions can configure a proxy',
  '无效的代理类型': 'Invalid proxy type',
  '代理主机不能为空': 'Proxy host cannot be empty',
  '代理主机过长': 'Proxy host is too long',
  '代理主机不能包含空白或控制字符': 'Proxy host cannot contain whitespace or control characters',
  '代理端口必须在 1-65535 之间': 'Proxy port must be between 1 and 65535',
  '无效的代理用户名': 'Invalid proxy username',
  '代理用户名过长': 'Proxy username is too long',
  '代理用户名不能包含控制字符': 'Proxy username cannot contain control characters',
  '代理密码过长': 'Proxy password is too long',
  '代理配置不完整': 'Incomplete proxy configuration',
  '代理连接超时': 'Proxy connection timed out',
  '代理连接已关闭': 'Proxy connection closed',
  '代理响应数据过大': 'Proxy response data is too large',
  '代理响应头过大': 'Proxy response header is too large',
  '代理返回无效的 HTTP 响应': 'Proxy returned an invalid HTTP response',
  '代理认证失败': 'Proxy authentication failed',
  '代理拒绝连接到目标主机': 'Proxy refused to connect to the target host',
  '代理连接失败': 'Proxy connection failed',
  '代理规则不允许连接': 'Proxy rules do not allow this connection',
  '代理网络不可达': 'Proxy network unreachable',
  '代理主机不可达': 'Proxy host unreachable',
  '代理不支持该命令': 'Proxy does not support this command',
  '代理不支持该地址类型': 'Proxy does not support this address type',
  '代理用户名或密码过长': 'Proxy username or password is too long',
  '代理要求用户名密码认证': 'Proxy requires username/password authentication',
  '代理不支持所选认证方式': 'Proxy does not support the selected authentication method',
  '代理返回无效的 SOCKS5 响应': 'Proxy returned an invalid SOCKS5 response',
  '代理返回不支持的地址类型': 'Proxy returned an unsupported address type',
  '目标主机无效': 'Invalid target host',
  '目标端口无效': 'Invalid target port',
  '目标域名无效或过长': 'Invalid or overly long target domain',
  '目标 IPv6 地址无效': 'Invalid target IPv6 address',
  '代理主机无效': 'Invalid proxy host',
  '代理端口无效': 'Invalid proxy port',
  '代理用户名包含非法字符': 'Proxy username contains illegal characters',
  '代理密码包含非法字符': 'Proxy password contains illegal characters',
  '跳板隧道已关闭': 'Jump tunnel closed',
  '上游跳板连接已断开': 'Upstream jump host connection lost',
  'SSH 连接依赖尚未初始化': 'SSH connection dependencies are not initialized',
  '请先连接该 SSH 会话后再启动端口转发':
    'Connect the SSH session before starting port forwarding',
  '端口转发规则不存在': 'Port forwarding rule not found',
  '无效的端口转发规则 ID': 'Invalid port forwarding rule ID',
  '无效的端口转发参数': 'Invalid port forwarding parameters',
  '无效的端口转发类型': 'Invalid port forwarding type',
  '无效的转发名称': 'Invalid forwarding name',
  '转发名称过长': 'Forwarding name is too long',
  '所属会话不存在': 'Owning session does not exist',
  '只有 SSH 会话可以配置端口转发': 'Only SSH sessions can configure port forwarding',
  '无效的自启设置': 'Invalid auto-start setting',
  '保存端口转发规则失败': 'Failed to save port forwarding rule',
  'SOCKS5 握手超时': 'SOCKS5 handshake timed out',
  'SOCKS5 客户端连接已关闭': 'SOCKS5 client connection closed',
  'SOCKS5 客户端不支持无认证方式': 'SOCKS5 client does not support no-auth mode',
  '不支持的 SOCKS5 版本': 'Unsupported SOCKS5 version',
  '不支持的 SOCKS5 命令': 'Unsupported SOCKS5 command',
  '不支持的 SOCKS5 地址类型': 'Unsupported SOCKS5 address type',
  '无效的 SOCKS5 方法协商': 'Invalid SOCKS5 method negotiation',
  '无效的 SOCKS5 目标域名': 'Invalid SOCKS5 target domain',
  '无效的 SOCKS5 目标端口': 'Invalid SOCKS5 target port',
  '无效的导出参数': 'Invalid export parameters',
  '无效的 JSON 文件': 'Invalid JSON file',
  '导入文件过大（上限 5 MB）': 'Import file is too large (limit 5 MB)',
  '不支持的导入文件版本': 'Unsupported import file version',
  '导入文件缺少会话列表': 'Import file is missing the session list',
  '导入文件包含过多会话（上限 500 条）': 'Import file contains too many sessions (limit 500)',
  '无效的 SSH 配置文件': 'Invalid SSH config file',
  'SSH 配置文件过大（上限 1 MB）': 'SSH config file is too large (limit 1 MB)',
  '无效的导入参数': 'Invalid import parameters',
  '无效的导入来源': 'Invalid import source',
  '无效的导入候选列表': 'Invalid import candidate list',
  '无效的导入选择列表': 'Invalid import selection list',
  '导入依赖未初始化': 'Import dependencies are not initialized',
  '未找到 ~/.ssh/config': '~/.ssh/config not found',
  '所选路径不是文件': 'Selected path is not a file',
  '单次导出的会话数量过多': 'Too many sessions selected for export',
  '无效的会话列表': 'Invalid session list',
  '选择会话 JSON 文件': 'Choose session JSON file',
  '选择 SSH Config 文件': 'Choose SSH config file',
  '导出会话': 'Export sessions',
  '所有文件': 'All files',
  '无效的 RDP 启动参数': 'Invalid RDP launch parameters',
  '确认共享本地驱动器': 'Confirm local drive sharing',
  '远程桌面目标：': 'Remote Desktop target: ',
  '将共享以下本地驱动器：': 'Local drives to share: ',
  '请核对目标和盘符。仅此次不共享会同时关闭驱动器和剪贴板共享。': 'Verify the target and drives. Not sharing this time disables both drive and clipboard sharing.',
  '仅此次不共享': 'Do not share this time',
  '确认共享并启动': 'Share and launch',
  '请先断开连接并撤销 MCP 授权，再修改目标或登录身份': 'Disconnect and revoke MCP access before changing the target or login identity',
  '目标或用户名已变化，请重新输入 SSH 密码或另建会话': 'The target or username changed. Re-enter the SSH password or create a new session',
  '代理目标或用户名已变化，请清除或重新输入代理密码': 'The proxy target or username changed. Clear or re-enter the proxy password',
  '导出文件超过 5 MB，请分批导出': 'Export exceeds 5 MB. Export in smaller batches',
  '该会话不是 RDP 会话': 'This session is not an RDP session',
  'RDP 显示或共享配置已损坏，请重新编辑会话': 'RDP display or sharing settings are corrupted; re-edit the session',
  '会话配置已变化，请重新确认共享设置': 'Session configuration changed; confirm drive sharing again',
  '正在启动远程桌面，请稍候': 'Remote Desktop is already launching; please wait',
  '创建远程桌面临时目录失败': 'Failed to create RDP temp directory',
  '写入远程桌面临时配置失败': 'Failed to write RDP temp config',
  '启动远程桌面超时': 'Timed out launching Remote Desktop',
  '启动远程桌面失败': 'Failed to launch Remote Desktop',
  '无效的 RDP 选项': 'Invalid RDP options',
  '无效的 RDP 显示模式': 'Invalid RDP display mode',
  '多屏设置必须为布尔值': 'Multi-monitor setting must be boolean',
  '无效的 RDP 声音设置': 'Invalid RDP sound setting',
  '无效的 RDP 性能设置': 'Invalid RDP performance setting',
  '剪贴板共享设置必须为布尔值': 'Clipboard sharing must be boolean',
  '无效的本地驱动器设置': 'Invalid local drive setting',
  '本地驱动器只接受单个盘符（A-Z）': 'Local drives accept only single letters A-Z',
  '分辨率宽度必须为整数': 'Resolution width must be an integer',
  '分辨率高度必须为整数': 'Resolution height must be an integer',
  '分辨率宽度必须在 640-4096 之间': 'Resolution width must be between 640 and 4096',
  '分辨率高度必须在 480-2048 之间': 'Resolution height must be between 480 and 2048',
  '分辨率宽度和高度必须同时设置或同时留空': 'Width and height must both be set or both empty',
  '无效的 RDP 用户名': 'Invalid RDP username',
  'RDP 用户名过长': 'RDP username is too long',
  'RDP 用户名不能包含控制字符': 'RDP username must not contain control characters',
  'RDP 主机不能为空': 'RDP host cannot be empty',
  'RDP 主机过长': 'RDP host is too long',
  'RDP 主机不能包含空白或控制字符': 'RDP host must not contain whitespace or control characters',
  'RDP 主机格式无效（不能包含端口、URL、路径或参数）': 'Invalid RDP host (no port, URL, path or parameters)',
  'RDP IPv6 地址格式无效': 'Invalid RDP IPv6 address',
  'RDP IPv4 地址格式无效': 'Invalid RDP IPv4 address',
  'RDP 主机格式无效': 'Invalid RDP host format',
  '目标分组不存在': 'Target group not found',
  '无效的分组': 'Invalid group',
  '无效的收藏设置': 'Invalid favorite setting',
  '无效的会话移动参数': 'Invalid session move parameters',
  '目标插入位置无效': 'Invalid target insertion position',
  '目标插入位置不存在': 'Target insertion position not found',
  '目标插入位置不在目标分组内': 'Target insertion position is not in the target group',
  '该 SSH 会话正在使用或存在跳板/转发/授权依赖，无法切换为 RDP，请处理依赖或另建会话': 'This SSH session is in use or has jump/forward/grant dependencies and cannot switch to RDP; resolve them or create a new session',
  '无效的分组参数': 'Invalid group parameters',
  '分组不存在': 'Group not found',
  '保存分组失败': 'Failed to save group',
  '分组名称不能为空': 'Group name cannot be empty',
  '分组名称不能超过 64 个字符': 'Group name cannot exceed 64 characters',
  '分组名称不能包含控制字符': 'Group name must not contain control characters',
  '父分组不存在': 'Parent group not found',
  '分组最多嵌套 8 层': 'Groups can nest at most 8 levels',
  '无效的父分组': 'Invalid parent group',
  '无效的分组 ID': 'Invalid group ID',
  '移动分组请使用移动接口': 'Use the move API to move groups',
  '分组不能移动到自身内部': 'A group cannot move into itself',
  '不能将分组移动到其子分组内': 'A group cannot move into its descendant',
  '无效的插入位置': 'Invalid insertion position',
  '无效的分组移动参数': 'Invalid group move parameters',
  '分组层级存在循环引用': 'Group hierarchy contains a cycle',
  '无效的标签列表': 'Invalid tag list',
  '无效的标签': 'Invalid tag',
  '标签长度不能超过 32 个字符': 'Tag cannot exceed 32 characters',
  '标签数量不能超过 12 个': 'At most 12 tags are allowed',
  '无效的备注': 'Invalid note',
  '备注长度不能超过 2000 个字符': 'Note cannot exceed 2000 characters',
  '无效的会话颜色': 'Invalid session color',
  '分组路径超过 8 层': 'Group path exceeds 8 levels',
  '分组路径格式无效': 'Invalid group path',
  '分组顺序格式无效，已忽略': 'Invalid group order ignored',
  '未配置分组存储，已导入为未分组': 'Group storage unavailable; imported as ungrouped',
  '运行已停止': 'Run stopped',
  '系统终止，工具调用未执行': 'Terminated by system; tool call not executed',
  '运行已停止，该工具调用未执行。': 'The run was stopped; this tool call was not executed.',
  '该主机有 Agent 任务正在运行，请先停止或等待完成': 'This host has an Agent task running; stop it or wait for it to finish first',
  '无效的运行状态筛选': 'Invalid run status filter',
  '无效的验收状态筛选': 'Invalid verification status filter',
  '无效的任务记录分页参数': 'Invalid task record pagination parameters',
  '无效的任务详情参数': 'Invalid task detail parameters',
  '无效的目录比较参数': 'Invalid directory comparison parameters',
  '重复的比较请求 ID': 'Duplicate directory comparison request ID',
  '已有目录比较正在进行，请先停止当前比较':
    'A directory comparison is already running; stop it first',
  '目录目标已失效，请重新选择实际目录':
    'The directory target is no longer valid; choose a real directory again',
  '连接已断开或已重连，请重新连接并核对两侧目录':
    'The connection was lost or reconnected; reconnect and verify both directories',
  '比较已取消': 'Comparison cancelled',
  '目录比较失败，请重试': 'Directory comparison failed; please try again',
  '根目录条目或结果过大，请缩小范围后重试':
    'The root directory entries or result are too large; narrow the scope and try again',
  '读取超时，请缩小范围后重试': 'Read timed out; narrow the scope and try again',
  '无法读取根目录，请检查权限后重试':
    'Cannot read the root directory; check permissions and try again',
}

interface PatternRule {
  pattern: RegExp
  replace: (...groups: string[]) => string
}

const PATTERNS: PatternRule[] = [
  {
    pattern: /^书签名称不能超过 (\d+) 个字符$/,
    replace: (count) => `Bookmark names can contain up to ${count} characters.`
  },
  {
    pattern: /^每个会话最多保存 (\d+) 条书签$/,
    replace: (count) => `Each session supports up to ${count} bookmarks.`
  },
  {
    pattern: /^该会话已有同名书签“(.*)”，请使用其他名称$/,
    replace: (name) => `A bookmark named “${name}” already exists in this session. Choose another name.`
  },
  {
    pattern: /^相同路径的书签已存在：“(.*)”，可直接修改该条目$/,
    replace: (name) => `These paths are already saved in “${name}”. Edit that bookmark instead.`
  },
  {
    pattern: /^远端目录已解析到其他位置：(.*)$/,
    replace: (path) => `The remote folder now resolves to ${path}`
  },
  {
    pattern: /^本地目录已解析到其他位置：(.*)$/,
    replace: (path) => `The local folder now resolves to ${path}`
  },
  {
    pattern: /^模型接口返回 HTTP (\d+)(.*)$/,
    replace: (code, detail) => `Model endpoint returned HTTP ${code}${detail}`
  },
  {
    pattern: /^禁止覆盖敏感请求头：(.*)$/,
    replace: (name) => `Custom header override not allowed: ${name}`
  },
  {
    pattern: /^模型评估风险更高（(\w+)）；本地判定：(.*)$/,
    replace: (risk, reason) => `Model assessed higher risk (${risk}); local assessment: ${reason}`
  },
  {
    pattern: /^文件超过 (\d+) KB，无法在编辑器中打开$/,
    replace: (kb) => `File exceeds ${kb} KB and cannot be opened in the editor`
  },
  {
    pattern: /^文件超过 (\d+) KB，无法读取$/,
    replace: (kb) => `File exceeds ${kb} KB and cannot be read`
  },
  {
    pattern: /^主机指纹已变化，已阻断连接（原 (.*)，当前 (.*)）$/,
    replace: (oldFp, newFp) => `Host key changed; connection blocked (was ${oldFp}, now ${newFp})`
  },
  {
    pattern: /^已达到最大步数上限（(\d+) 步）$/,
    replace: (n) => `Reached the maximum step limit (${n} steps)`
  },
  {
    pattern: /^未知工具：(.*)$/,
    replace: (name) => `Unknown tool: ${name}`
  },
  {
    pattern: /^错误：未知工具 "(.*)"，已拒绝执行。$/,
    replace: (name) => `Error: unknown tool "${name}", execution refused.`
  },
  {
    pattern: /^错误：(.*)$/,
    replace: (msg) => `Error: ${msg}`
  },
  {
    pattern: /^工具执行失败：(.*)$/,
    replace: (msg) => `Tool execution failed: ${msg}`
  },
  {
    pattern: /^工具执行异常：(.*)$/,
    replace: (msg) => `Tool execution error: ${msg}`
  },
  {
    pattern: /^计划已更新（(\d+) 步）$/,
    replace: (n) => `Plan updated (${n} steps)`
  },
  {
    pattern: /^用户回答：(.*)$/,
    replace: (a) => `User answer: ${a}`
  },
  {
    pattern: /^工具参数不是合法 JSON：(.*)$/,
    replace: (msg) => `Tool arguments are not valid JSON: ${msg}`
  },
  {
    pattern: /^无法读取远端文件：(.*)$/,
    replace: (msg) => `Cannot read remote file: ${msg}`
  },
  {
    pattern: /^写入远端文件失败：(.*)$/,
    replace: (msg) => `Failed to write remote file: ${msg}`
  },
  {
    pattern: /^输出第 (\d+) 页（共 (\d+) 页）/,
    replace: (a, b) => `output page ${a} of ${b}`
  },
  {
    pattern: /^采集失败（退出码 (\d+)）$/,
    replace: (code) => `Collection failed (exit code ${code})`
  },
  {
    pattern: /^获取最新版本失败\s*[（(]\s*HTTP\s*(\d+)\s*[）)]$/,
    replace: (code) => `Failed to fetch the latest version (HTTP ${code})`
  },
  {
    pattern: /^写入 (.*)（(\d+) 字节，编码 ([A-Z0-9]+)(，仅新建)?）$/,
    replace: (path, bytes, enc, createOnly) =>
      `Write ${path} (${bytes} bytes, encoding ${enc}${createOnly ? ', create only' : ''})`
  },
  {
    pattern: /^读取敏感文件 (.*)$/,
    replace: (path) => `Read sensitive file ${path}`
  }  ,
  {
    pattern: /^同级分组已存在同名“(.+)”$/,
    replace: (a0) => `Sibling group "${a0}" already exists`
  }  ,
  {
    pattern: /^分组“(.+)”上移后与同级分组重名，请先改名或移动$/,
    replace: (a0) => `Group "${a0}" would conflict with a sibling after lifting; rename or move it first`
  }  ,
  {
    pattern: /^存在多个同名会话候选，无法自动匹配（(\d+) 个）$/,
    replace: (count) => `Cannot automatically match ${count} sessions with the same name`
  },
  {
    pattern: /^会话“(.+)”的跳板机会话未能导入，请检查选择和冲突策略$/,
    replace: (name) => `Jump host unavailable for "${name}". Check the selection and conflict policy`
  },
  {
    pattern: /^第 (\d+) 条会话已跳过：(.+)$/,
    replace: (index, reason) => `Session ${index} skipped: ${tr(reason)}`
  },
  {
    pattern: /^会话“(.+)”的跳板机不在导出范围内，已置为直连$/,
    replace: (name) => `The jump host for "${name}" was not exported. The exported session uses a direct connection`
  },
  {
    pattern: /^会话“(.+)”存在多个同名候选，已跳过$/,
    replace: (a0) => `Session "${a0}" has multiple same-name candidates; skipped`
  }  ,
  {
    pattern: /^会话“(.+)”存在多个同名候选，无法确定覆盖目标，请重新预览或选择新建副本$/,
    replace: (a0) => `Session "${a0}" has multiple same-name candidates; cannot choose an overwrite target. Re-preview or create a duplicate`
  }  ,
  {
    pattern: /^会话“(.+)”的目标已变化，请重新预览后再导入$/,
    replace: (a0) => `The target for session "${a0}" changed; re-preview before importing`
  }  ,
  {
    pattern: /^会话“(.+)”协议不同，不能自动覆盖，请另建副本$/,
    replace: (a0) => `Session "${a0}" has a different protocol and cannot be overwritten automatically; create a duplicate`
  }  ,
  {
    pattern: /^会话“(.+)”的目标或登录身份已改变，可能继承凭据或授权；请另建副本或先撤销授权$/,
    replace: (a0) => `The target or login identity of session "${a0}" changed and may inherit credentials or grants; create a duplicate or revoke grants first`
  }  ,
  {
    pattern: /^会话“(.+)”创建目标分组失败：(.+)$/,
    replace: (a0, a1) => `Failed to create target group for session "${a0}": ${a1}`
  }  ,
  {
    pattern: /^会话“(.+)”覆盖失败：(.+)$/,
    replace: (a0, a1) => `Failed to overwrite session "${a0}": ${a1}`
  }  ,
  {
    pattern: /^会话“(.+)”导入失败：(.+)$/,
    replace: (a0, a1) => `Failed to import session "${a0}": ${a1}`
  }  ,
  {
    pattern: /^会话“(.+)”已跳过：(.+)$/,
    replace: (a0, a1) => `Session "${a0}" skipped: ${a1}`
  }  ,
  {
    pattern: /^会话“(.+)”的端口转发“(.+)”导入失败：(.+)$/,
    replace: (session, rule, reason) => `Failed to import port forward "${rule}" for session "${session}": ${tr(reason)}`
  }  ,
  {
    pattern: /^导入会话排序保存失败：(.+)$/,
    replace: (a0) => `Failed to save imported session order: ${a0}`
  }
]

export function tr(message: string): string {
  if (!message) return message
  let english: 'en' | 'zh' = 'zh'
  try {
    english = getSettings().language
  } catch {
    // Settings unavailable before the database is ready; keep the original message.
  }
  if (english !== 'en') return message
  const exact = EN[message]
  if (exact) return exact
  for (const rule of PATTERNS) {
    const m = rule.pattern.exec(message)
    if (m) return rule.replace(...m.slice(1))
  }
  return message
}

/** Translates a message and interpolates {param} placeholders. */
export function trFormat(message: string, params: Record<string, string | number>): string {
  let out = tr(message)
  for (const [key, value] of Object.entries(params)) {
    out = out.split(`{${key}}`).join(String(value))
  }
  return out
}


export function currentLanguage(): 'en' | 'zh' {
  try {
    return getSettings().language
  } catch {
    return 'zh'
  }
}
