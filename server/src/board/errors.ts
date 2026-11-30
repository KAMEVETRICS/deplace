/** An error the API and MCP layers report to the caller as-is. */
export class BoardError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "BoardError";
  }
}
