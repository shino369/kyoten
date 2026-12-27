/** Cordis plugin for the live ACP profile. */
import { processHookInput } from '../../.claude/hooks/guard.js';

export const name = 'live-guard';
export const inject = ['tools'];

/** @param {{tools:{guard:(check:(exec:{name:string,arguments?:unknown})=>string|undefined)=>void},provide:(key:string,ready:boolean)=>void}} ctx */
export function apply(ctx) {
  ctx.tools.guard((exec) => {
    if (/(^|_)mcp(_|$)/i.test(exec.name))
      return 'MCP tools are disabled in live sessions.';
    const result = processHookInput(
      {
        cwd: process.cwd(),
        tool_name: exec.name,
        tool_input: exec.arguments,
      },
      { harness: 'dsh' }
    );
    return result?.hookSpecificOutput.permissionDecisionReason;
  });
  ctx.provide('liveGuard', true);
}
