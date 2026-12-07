(function initSproutLogger(){
  let existing = null;
  try { if (typeof globalThis !== 'undefined') { existing = globalThis.__SPROUT_LOGGER_SINGLETON__ || globalThis.SproutLogger || null; } } catch (_) {}
  if (existing && typeof existing === 'object') {
    try { if (typeof globalThis !== 'undefined') globalThis.SproutLogger = existing; } catch (_) {}
    try { if (typeof globalThis !== 'undefined' && !globalThis.__SPROUT_LOGGER_PATCHED__ && typeof existing.patchConsole === 'function') { existing.patchConsole(); globalThis.__SPROUT_LOGGER_PATCHED__ = true; } } catch (_) {}
    try { if (typeof module !== 'undefined' && module.exports) module.exports = existing; } catch (_) {}
    return;
  }
  const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 90 };
  const MAP = { none: 'silent', error: 'error', warn: 'warn', log: 'info', info: 'info', debug: 'debug' };
  function siteLevel(){ try{ const sc=globalThis.SiteConfig||{}; const v=MAP[String(sc.LOG_LEVEL||'').toLowerCase()]; if(v&&v in LEVELS) return v; }catch(_){} return null; }
  function sproutEnv(){ try{ const v=String(globalThis.SPROUT_LOG_LEVEL||'').toLowerCase(); if(v in LEVELS) return v; }catch(_){} return null; }
  const state = { level: sproutEnv() || siteLevel() || 'info', prefix: 'SPROUT' };
  const __orig = (()=>{ try{ const c=console||{}; const f=function(){}; return { log:(c.log||f).bind(console), info:(c.info||c.log||f).bind(console), warn:(c.warn||c.log||f).bind(console), error:(c.error||c.log||f).bind(console), debug:(c.debug||c.log||f).bind(console), trace:(c.trace||c.log||f).bind(console) }; }catch(_){ const n=function(){}; return { log:n, info:n, warn:n, error:n, debug:n, trace:n }; }})();
  function resolve(){ return sproutEnv() || siteLevel() || state.level; }
  function allow(m){ const thr=LEVELS[resolve()]||LEVELS.info; const lvl=LEVELS[m]??LEVELS.info; return lvl>=thr; }
  function fmt(args){ const t=new Date().toISOString(); return [`${t} [${state.prefix}]`, ...args]; }
  const logger = { setLevel(l){ const v=String(l||'').toLowerCase(); if(v in LEVELS) state.level=v; return state.level; }, getLevel(){ return state.level; }, setPrefix(p){ state.prefix=String(p||'SPROUT'); return state.prefix; }, getPrefix(){ return state.prefix; }, debug:(...a)=>{ if(allow('debug')) __orig.debug(...fmt(a)); }, info:(...a)=>{ if(allow('info')) __orig.info(...fmt(a)); }, warn:(...a)=>{ if(allow('warn')) __orig.warn(...fmt(a)); }, error:(...a)=>{ if(allow('error')) __orig.error(...fmt(a)); }, trace:(...a)=>{ if(allow('debug')) __orig.trace(...fmt(a)); }, patchConsole(){ try{ const map={log:'info',info:'info',warn:'warn',error:'error',debug:'debug',trace:'trace'}; Object.entries(map).forEach(([from,to])=>{ const fn=(...args)=>logger[to](...args); try{ Object.defineProperty(fn,'name',{value:`sproutLogger_${to}`}); }catch(_){ } try{ console[from]=fn; }catch(_){ } }); }catch(_){ } } };
  try { if (typeof globalThis !== 'undefined') globalThis.SproutLogger = logger; } catch(_){}
  try { if (typeof globalThis !== 'undefined') globalThis.__SPROUT_LOGGER_SINGLETON__ = logger; } catch(_){}
  try { if (typeof globalThis !== 'undefined' && !globalThis.__SPROUT_LOGGER_PATCHED__) { logger.patchConsole(); globalThis.__SPROUT_LOGGER_PATCHED__ = true; } } catch(_){}
  try { if (typeof module !== 'undefined' && module.exports) module.exports = logger; } catch(_){}
})();

