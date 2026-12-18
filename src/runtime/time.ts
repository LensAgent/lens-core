// These tools own their deadline and never yield a background receipt.
export function isWaitTool(id: unknown): boolean {
  return id === 'wait_tools' || id === 'wait_agents'
}
