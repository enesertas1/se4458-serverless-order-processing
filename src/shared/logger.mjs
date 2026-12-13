// Minimal structured logger. One JSON object per line makes the logs searchable
// in CloudWatch Logs Insights, e.g.  filter orderId = "ORD-1001"

function write(level, message, fields = {}) {
  const entry = { level, message, ...fields, timestamp: new Date().toISOString() };
  const line = JSON.stringify(entry);
  if (level === 'ERROR') console.error(line);
  else console.log(line);
}

export const log = {
  info: (message, fields) => write('INFO', message, fields),
  warn: (message, fields) => write('WARN', message, fields),
  error: (message, fields) => write('ERROR', message, fields),
};
