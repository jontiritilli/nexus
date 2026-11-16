/** Message text for a caught value; catch clauses give `unknown`, not `Error`. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
