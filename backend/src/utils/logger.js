export function logEvent(level, component, event, meta = {}) {
  const safeMeta = { ...meta };
  // Never log raw message content, API keys, or bearer tokens
  delete safeMeta.message;
  delete safeMeta.rawMessage;
  delete safeMeta.token;
  delete safeMeta.accessToken;
  delete safeMeta.workspaceToken;
  delete safeMeta.apiKey;

  const entry = {
    timestamp: new Date().toISOString(),
    level,
    component,
    event,
    ...safeMeta,
  };

  if (process.env.NODE_ENV === 'test' && process.env.SAFORA_TEST_LOGS !== 'true') {
    return entry;
  }

  const line = JSON.stringify(entry);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);

  return entry;
}
