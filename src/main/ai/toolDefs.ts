import type { ChatFunctionDef } from './llm'

/** Pure tool schema definitions shared by the runner and executor (no Electron imports). */
export const TOOL_DEFINITIONS: ChatFunctionDef[] = [
  {
    name: 'exec_command',
    description:
      'Run a non-interactive shell command on the remote host through a separate SSH exec channel. ' +
      'Returns exit code, stdout, stderr and truncation flags. Use for diagnostics; never for interactive programs (vim/top). ' +
      'Large output is truncated and can be fetched page by page with read_output.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run' },
        cwd: { type: 'string', description: 'Optional absolute working directory' },
        timeoutMs: { type: 'number', description: 'Timeout in milliseconds (1000-120000)' },
        model_risk: {
          type: 'string',
          enum: ['low', 'medium', 'high'],
          description: 'Your own risk assessment of this command'
        }
      },
      required: ['command'],
      additionalProperties: false
    }
  },
  {
    name: 'read_output',
    description:
      'Fetch one page of a previously truncated or paginated tool output (exec_command / read_file / list_dir). ' +
      'Use the output_id and page values reported in the previous tool result.',
    parameters: {
      type: 'object',
      properties: {
        output_id: { type: 'string', description: 'Output identifier returned by the tool' },
        page: { type: 'number', description: '1-based page number (default 1)' }
      },
      required: ['output_id'],
      additionalProperties: false
    }
  },
  {
    name: 'read_terminal_output',
    description:
      'Read the most recent output of an interactive terminal buffer (ANSI escape sequences are stripped). Optionally filter with a substring.',
    parameters: {
      type: 'object',
      properties: {
        max_chars: { type: 'number', description: 'Max chars to return (256-16384)' },
        filter: { type: 'string', description: 'Optional substring filter' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'list_dir',
    description: 'List a remote directory via SFTP. Paths without a leading slash are relative to the home directory.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Remote POSIX path' } },
      required: ['path'],
      additionalProperties: false
    }
  },
  {
    name: 'read_file',
    description: 'Read a remote text file (UTF-8 or GBK) up to 256 KB via SFTP.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Remote POSIX path' } },
      required: ['path'],
      additionalProperties: false
    }
  },
  {
    name: 'write_file',
    description:
      'Write a complete text file to the remote host via SFTP (atomic: temp file then rename). ' +
      'Always requires user approval; writes to sensitive paths require explicit second confirmation.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Remote POSIX path' },
        content: { type: 'string', description: 'Full new file content' },
        encoding: { type: 'string', enum: ['utf8', 'gbk'], description: 'Text encoding (default utf8)' },
        create_only: { type: 'boolean', description: 'Fail if the file already exists' }
      },
      required: ['path', 'content'],
      additionalProperties: false
    }
  },
  {
    name: 'list_port_forwards',
    description:
      'List configured and running local/remote/dynamic port forwarding rules and traffic state for the current SSH session. ' +
      'Read-only local data; no remote command is executed.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'get_monitor_snapshot',
    description:
      'Read a structured server monitoring snapshot for the current session (OS, sampling status, CPU%, load, memory/swap, disk/network throughput, disk mount usage and top 10 processes). Read-only.',
    parameters: {
      type: 'object',
      properties: {
        refresh: {
          type: 'boolean',
          description:
            'Force a fresh probe instead of using a cached snapshot up to 5 seconds old (default false)'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'verify_check',
    description:
      'Run one user-confirmed read-only verification check by its check_id (only check_id is accepted; ' +
      'definitions, commands and expected conditions are fixed by the user before the run and cannot be supplied by the model). ' +
      'Use after any state change to re-verify; a check result never makes a failed check pass.',
    parameters: {
      type: 'object',
      properties: {
        check_id: {
          type: 'string',
          description: 'User-confirmed verification check id (for example check-1)'
        }
      },
      required: ['check_id'],
      additionalProperties: false
    }
  },
  {
    name: 'update_plan',
    description: 'Maintain a visible task plan with statuses pending/in_progress/done/blocked.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'blocked'] }
            },
            required: ['title', 'status'],
            additionalProperties: false
          }
        }
      },
      required: ['steps'],
      additionalProperties: false
    }
  },
  {
    name: 'ask_user',
    description: 'Ask the user a clarifying question when you are missing information that cannot be discovered remotely.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional short choices'
        }
      },
      required: ['question'],
      additionalProperties: false
    }
  }
]

export function getToolDefinition(name: string): ChatFunctionDef | undefined {
  return TOOL_DEFINITIONS.find((t) => t.name === name)
}
