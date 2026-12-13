export function resolvePrivateLifeChoice() {
  const endpoint = process.env.ARGENT_MODEL_ENDPOINT || 'https://api.openai.com/v1/chat/completions';
  const model = process.env.ARGENT_MODEL_ID || 'gpt-4o-mini';
  const apiKeyEnv = process.env.ARGENT_MODEL_KEY_ENV || 'ARGENT_MODEL_API_KEY';
  return {
    provider: 'configured-openai-compatible',
    model,
    endpoint,
    apiKey: process.env[apiKeyEnv] || '',
    route: [apiKeyEnv, endpoint],
  };
}
