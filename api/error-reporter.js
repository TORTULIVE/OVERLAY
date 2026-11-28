const MAX_FIELD_LENGTH = 10000;

function createErrorReporter({ source, secrets = [] }) {
  const protectedValues = secrets.filter((value) => typeof value === 'string' && value.length >= 4);

  function sanitize(value, limit = MAX_FIELD_LENGTH) {
    let text = String(value || '');
    protectedValues.forEach((secret) => {
      text = text.split(secret).join('[REDACTED]');
    });
    return text
      .replace(/((?:api[_-]?key|admin[_-]?key|authorization|cookie)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]')
      .replace(/\+\d{7,15}/g, '[REDACTED_PHONE]')
      .slice(0, limit);
  }

  function report(error, context = {}) {
    const value = error instanceof Error ? error : new Error(String(error || 'Error desconocido'));
    const details = [
      context.accion && `accion=${context.accion}`,
      context.metodo && `metodo=${context.metodo}`,
      context.ruta && `ruta=${context.ruta}`,
      Number.isInteger(context.estadoHttp) && `estadoHttp=${context.estadoHttp}`,
      context.codigo && `codigo=${context.codigo}`,
      context.usuario && `usuario=${context.usuario}`,
    ].filter(Boolean).map((detail) => sanitize(detail, 1000)).join(' ');
    console.error(`[${source}] ${sanitize(value.stack || value.message)}${details ? ` (${details})` : ''}`);
  }

  return { report };
}

module.exports = { createErrorReporter };
