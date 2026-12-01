async function errorDetail(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { detail?: unknown };
    return typeof body.detail === "string" ? body.detail : undefined;
  } catch {
    return undefined;
  }
}

export async function ensureApiResponse(
  response: Response,
  context = "API request",
): Promise<void> {
  if (response.ok) return;
  const message =
    (await errorDetail(response)) ?? `HTTP error! status: ${response.status}`;
  console.error(`Error in ${context}:`, message);
  throw new Error(message);
}

export async function handleApiResponse<T>(
  response: Response,
  context?: string,
): Promise<T> {
  await ensureApiResponse(response, context);
  return response.json();
}
