import { DEFAULT_VISITOR_COOKIE_NAME } from './cookies.js';

export const DEFAULT_PROXY_PATH = '/zt';

export interface ZumpoTrackingScriptOptions {
  /** First-party proxy route path in your app. Defaults to `'/zt'`. */
  proxyPath?: string;
  /** First-party visitor cookie name. Defaults to `'_zmp_id'`. */
  cookieName?: string;
  /** Automatically send a `PageView` event on script initialization. Defaults to `true`. */
  autoPageView?: boolean;
  /** Emit diagnostic logs to `console.debug`. Defaults to `false`. */
  debug?: boolean;
}

export interface ZumpoTrackingScriptProps {
  id: 'zumpo-tracking';
  dangerouslySetInnerHTML: {
    __html: string;
  };
}

/**
 * Serializes a value for safe embedding inside an inline `<script>` block.
 * Escapes `<`, `>`, `&`, U+2028, and U+2029 so untrusted or misconfigured
 * strings can never break out of `<script>...</script>` or inject HTML/JS.
 */
function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Renders a minimal, zero-dependency, CSP-friendly inline script that exposes
 * `window.zumpoTrack(eventName, payload?)` and forwards events to the first-party
 * `/zt` route using `navigator.sendBeacon` with a `fetch(..., { keepalive: true })`
 * fallback.
 *
 * `window.zumpoTrack(...)` synchronously returns the generated `eventId`
 * (`evt_<24-hex>`) so callers can pass the exact same `eventId` to a Server Action
 * or API route for deterministic browser + server deduplication.
 */
export function renderZumpoTrackingScript(
  options: ZumpoTrackingScriptOptions = {},
): string {
  const proxyPath =
    typeof options.proxyPath === 'string' && options.proxyPath.trim().length > 0
      ? options.proxyPath.trim()
      : DEFAULT_PROXY_PATH;
  const cookieName =
    typeof options.cookieName === 'string' && options.cookieName.trim().length > 0
      ? options.cookieName.trim()
      : DEFAULT_VISITOR_COOKIE_NAME;
  const autoPageView = options.autoPageView !== false;
  const debug = options.debug === true;

  const cfg = safeInlineJson({
    p: proxyPath,
    c: cookieName,
    a: autoPageView,
    d: debug,
  });

  return (
    `(function(w,d){` +
    `var C=${cfg};` +
    `if(w.__zumpoTrackingInit)return;` +
    `w.__zumpoTrackingInit=1;` +
    `function gid(){` +
    `try{var b=new Uint8Array(12);w.crypto.getRandomValues(b);var h="";` +
    `for(var i=0;i<b.length;i++)h+=(b[i]<16?"0":"")+b[i].toString(16);return "evt_"+h;}` +
    `catch(e){return "evt_"+Date.now().toString(16)+Math.random().toString(16).slice(2,14);}` +
    `}` +
    `function rck(n){` +
    `try{var a=(d.cookie||"").split(";");for(var i=0;i<a.length;i++){` +
    `var s=a[i].trim(),eq=s.indexOf("=");if(eq>0&&s.slice(0,eq)===n)return decodeURIComponent(s.slice(eq+1));` +
    `}}catch(e){}return undefined;` +
    `}` +
    `function send(body){` +
    `var json=JSON.stringify(body);` +
    `if(C.d&&w.console&&w.console.debug)w.console.debug("[zumpo-tracking]",body);` +
    `try{` +
    `if(w.navigator&&typeof w.navigator.sendBeacon==="function"){` +
    `var blob=new Blob([json],{type:"application/json"});` +
    `if(w.navigator.sendBeacon(C.p,blob))return;` +
    `}` +
    `}catch(e){}` +
    `try{` +
    `if(typeof w.fetch==="function"){` +
    `w.fetch(C.p,{method:"POST",headers:{"content-type":"application/json"},body:json,keepalive:true,credentials:"same-origin"}).catch(function(){});` +
    `}` +
    `}catch(e){}` +
    `}` +
    `function zumpoTrack(eventName,payload){` +
    `if(typeof eventName!=="string"||!eventName.trim())return "";` +
    `var p=payload&&typeof payload==="object"?payload:{};` +
    `var eid=typeof p.eventId==="string"&&p.eventId.trim()?p.eventId.trim():gid();` +
    `var u=p.user&&typeof p.user==="object"?Object.assign({},p.user):{};` +
    `var vid=rck(C.c),fbp=rck("_fbp"),fbc=rck("_fbc"),ttp=rck("_ttp");` +
    `if(vid&&!u.visitorId)u.visitorId=vid;` +
    `if(fbp&&!u.fbp)u.fbp=fbp;` +
    `if(fbc&&!u.fbc)u.fbc=fbc;` +
    `if(ttp&&!u.ttp)u.ttp=ttp;` +
    `var body={eventName:eventName.trim(),eventId:eid,eventSourceUrl:p.eventSourceUrl||(w.location?w.location.href:undefined),user:u};` +
    `if(p.customData!==undefined)body.customData=p.customData;` +
    `if(p.value!==undefined)body.value=p.value;` +
    `if(p.currency!==undefined)body.currency=p.currency;` +
    `send(body);` +
    `return eid;` +
    `}` +
    `w.zumpoTrack=zumpoTrack;` +
    `var q=w.__zumpoTrackQueue;` +
    `if(Array.isArray(q)){w.__zumpoTrackQueue=[];for(var j=0;j<q.length;j++){if(Array.isArray(q[j]))zumpoTrack(q[j][0],q[j][1]);}}` +
    `if(C.a)zumpoTrack("PageView");` +
    `})(window,document);`
  );
}

/**
 * Returns props suitable for spreading directly onto a `<script>` element in
 * Next.js App Router layouts without requiring React as a runtime dependency:
 *
 * ```tsx
 * <script {...getZumpoTrackingScriptProps({ proxyPath: '/zt' })} />
 * ```
 */
export function getZumpoTrackingScriptProps(
  options: ZumpoTrackingScriptOptions = {},
): ZumpoTrackingScriptProps {
  return {
    id: 'zumpo-tracking',
    dangerouslySetInnerHTML: {
      __html: renderZumpoTrackingScript(options),
    },
  };
}
