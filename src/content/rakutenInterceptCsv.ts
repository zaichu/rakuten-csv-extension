import { isHtmlResponse } from '../utils/csvDecoder';
import {
  CSV_INTERCEPT_ARM_TYPE,
  CSV_INTERCEPT_ARMED_TYPE,
  CSV_INTERCEPT_DISARM_TYPE,
  CSV_INTERCEPT_RESULT_TYPE,
} from '../types/extension';

export type InterceptRequestType =
  | 'form-submit'
  | 'requestSubmit'
  | 'anchor'
  | 'location'
  | 'window.open';

export interface InterceptResult {
  readonly ok: boolean;
  readonly buffer?: ArrayBuffer;
  readonly filename?: string;
  readonly contentType?: string;
  readonly status?: number;
  readonly requestType?: InterceptRequestType;
  readonly method?: string;
  readonly error?: string;
}

const SIGNAL_TYPE = CSV_INTERCEPT_ARM_TYPE;
const RESULT_TYPE = CSV_INTERCEPT_RESULT_TYPE;

let armed = false;
let currentNonce: string | undefined;
let originals: {
  formSubmit: (this: HTMLFormElement) => void;
  formRequestSubmit: (this: HTMLFormElement, submitter?: HTMLElement | null) => void;
  locationAssign: (url: string) => void;
  locationReplace: (url: string) => void;
  locationHref: PropertyDescriptor | undefined;
  locationAssignDesc: PropertyDescriptor | undefined;
  locationReplaceDesc: PropertyDescriptor | undefined;
  locationAssignOwn: boolean;
  locationReplaceOwn: boolean;
  locationHrefOwn: boolean;
  windowOpen: typeof window.open;
  windowOpenDesc: PropertyDescriptor | undefined;
  windowOpenOwn: boolean;
} | undefined;
let submitListener: ((event: Event) => void) | undefined;
let clickListener: ((event: MouseEvent) => void) | undefined;
let navigationListener: ((event: { destination?: { url?: string }; preventDefault?: () => void; canIntercept?: boolean }) => void) | undefined;
let pendingRequestType: 'form-submit' | 'requestSubmit' = 'form-submit';

function isArmed(): boolean {
  return armed;
}

function postResult(result: InterceptResult, nonce: string | undefined): void {
  window.postMessage(
    {
      type: RESULT_TYPE,
      nonce,
      ...result,
    },
    window.location.origin
  );
}

function buildFailure(
  requestType: InterceptRequestType,
  method: string,
  status: number | undefined,
  contentType: string
): string {
  return `${requestType} / method=${method} / status=${status ?? 'なし'} / contentType=${contentType || '不明'}`;
}

function resolveUrl(value: string | null | undefined): string {
  try {
    return new URL(value ?? '', window.location.href).href;
  } catch {
      void 0;
    return value ?? '';
  }
}

function buildRequest(form: HTMLFormElement, submitter?: HTMLElement | null): { url: string; method: string; body: BodyInit | undefined } {
  const method = ((submitter as HTMLButtonElement | null)?.getAttribute('formmethod') || form.getAttribute('method') || 'GET').toUpperCase();
  const enctype = (submitter as HTMLButtonElement | null)?.getAttribute('formenctype') || form.getAttribute('enctype') || 'application/x-www-form-urlencoded';
  const base = resolveUrl((submitter as HTMLButtonElement | null)?.getAttribute('formaction') || form.getAttribute('action'));
  if (method === 'GET' || method === 'HEAD') {
    const formData = new FormData(form);
    const submitterButton = submitter as HTMLButtonElement | null;
    if (submitterButton?.name) {
      formData.append(submitterButton.name, submitterButton.value);
    }
    const params = new URLSearchParams(formData as unknown as ConstructorParameters<typeof URLSearchParams>[0]);
    const url = new URL(base);
    url.search = params.toString();
    return { url: url.href, method, body: undefined };
  }
  const formData = new FormData(form);
  const submitterButton = submitter as HTMLButtonElement | null;
  if (submitterButton?.name) {
    formData.append(submitterButton.name, submitterButton.value);
  }
  const lower = enctype.toLowerCase();
  if (lower.includes('urlencoded')) {
    return { url: base, method, body: new URLSearchParams(formData as unknown as ConstructorParameters<typeof URLSearchParams>[0]) };
  }
  if (lower.includes('text/plain')) {
    const pairs: string[] = [];
    formData.forEach((value, key) => {
      pairs.push(`${key}=${typeof value === 'string' ? value : ''}`);
    });
    return { url: base, method, body: pairs.join('\r\n') };
  }
  return { url: base, method, body: formData };
}

function csvFilename(response: Response, download?: string): string | undefined {
  const disposition = response.headers.get('content-disposition') ?? '';
  const encoded = disposition.match(/(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i);
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1].trim());
    } catch {
      // 不正な拡張パラメーターは通常の filename にフォールバックする
    }
  }
  const plain = disposition.match(/(?:^|;)\s*filename\s*=\s*(?:"([^"]+)"|([^;]+))/i);
  const name = plain?.[1] || plain?.[2]?.trim() || download;
  if (name || !response.url) return name;
  try {
    const path = new URL(response.url).pathname;
    const basename = decodeURIComponent(path.slice(path.lastIndexOf('/') + 1));
    return /\.csv$/i.test(basename) ? basename : undefined;
  } catch {
    return undefined;
  }
}

async function runFetch(
  requestType: InterceptRequestType,
  url: string,
  method: string,
  body: BodyInit | undefined,
  nonce: string | undefined,
  download?: string
): Promise<void> {
  if (!armed || currentNonce !== nonce) {
    return;
  }
  disarm(nonce);
  const upperMethod = method.toUpperCase();
  let status: number | undefined;
  let contentType = '';
  try {
    const response = await fetch(url, {
      method: upperMethod,
      body,
      credentials: 'include',
    });
    status = response.status;
    contentType = response.headers.get('content-type') ?? '';
    if (!response.ok || isHtmlResponse('', contentType)) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(buildFailure(requestType, upperMethod, status, contentType));
    }
    const buffer = await response.arrayBuffer();
    if (isHtmlResponse(new Uint8Array(buffer))) {
      throw new Error(buildFailure(requestType, upperMethod, status, contentType));
    }
    postResult(
      {
        ok: true,
        buffer,
        filename: csvFilename(response, download),
        contentType,
        status,
        requestType,
        method: upperMethod,
      },
      nonce
    );
  } catch {
      void 0;
    postResult(
      {
        ok: false,
        error: buildFailure(requestType, upperMethod, status, contentType),
        contentType,
        status,
        requestType,
        method: upperMethod,
      },
      nonce
    );
  }
}

function patchFormMethods(): void {
  HTMLFormElement.prototype.submit = function (this: HTMLFormElement) {
    if (!armed) {
      return originals!.formSubmit.call(this);
    }
    pendingRequestType = 'form-submit';
    const request = buildRequest(this);
    void runFetch('form-submit', request.url, request.method, request.body, currentNonce);
    return;
  };

  HTMLFormElement.prototype.requestSubmit = function (this: HTMLFormElement, submitter?: HTMLElement | null) {
    if (!armed) {
      return originals!.formRequestSubmit.call(this, submitter);
    }
    pendingRequestType = 'requestSubmit';
    try {
      return originals!.formRequestSubmit.call(this, submitter);
    } finally {
      queueMicrotask(() => {
        pendingRequestType = 'form-submit';
      });
    }
  };
}

function restoreFormMethods(): void {
  if (!originals) {
    return;
  }
  try { HTMLFormElement.prototype.submit = originals.formSubmit; } catch { /* ignore */ }
  try { HTMLFormElement.prototype.requestSubmit = originals.formRequestSubmit; } catch { /* ignore */ }
}

function patchSubmitListener(): void {
  submitListener = (event: Event): void => {
    if (!armed) {
      return;
    }
    const form = event.target as HTMLFormElement | null;
    if (!form || form.tagName !== 'FORM') {
      return;
    }
    event.preventDefault();
    const submitter = (event as SubmitEvent).submitter as HTMLElement | null;
    const requestType = pendingRequestType;
    pendingRequestType = 'form-submit';
    const nonce = currentNonce;
    queueMicrotask(() => {
      if (!armed || currentNonce !== nonce) {
        return;
      }
      const request = buildRequest(form, submitter);
      void runFetch(requestType, request.url, request.method, request.body, nonce);
    });
  };
  document.addEventListener('submit', submitListener, true);
}

function restoreSubmitListener(): void {
  try {
    if (submitListener) {
      document.removeEventListener('submit', submitListener, true);
    }
  } catch { /* ignore */ }
}

function patchClickListener(): void {
  clickListener = (event: MouseEvent): void => {
    if (!armed) {
      return;
    }
    const target = (event.target as Element | null)?.closest?.('a') as HTMLAnchorElement | null;
    if (!target || !target.href) {
      return;
    }
    if (target.protocol === 'javascript:') {
      return;
    }
    event.preventDefault();
    const href = target.href;
    const nonce = currentNonce;
    const tryFetchAnchor = (attempts: number): void => {
      if (!armed || currentNonce !== nonce) {
        return;
      }
      if (attempts < 5) {
        setTimeout(() => tryFetchAnchor(attempts + 1), 0);
        return;
      }
      void runFetch('anchor', href, 'GET', undefined, nonce, target.download);
    };
    setTimeout(() => tryFetchAnchor(0), 0);
  };
  document.addEventListener('click', clickListener, true);
}

function restoreClickListener(): void {
  try {
    if (clickListener) {
      document.removeEventListener('click', clickListener, true);
    }
  } catch { /* ignore */ }
}

function patchLocation(): void {
  try {
    Object.defineProperty(window.location, 'assign', {
      value: (url: string) => {
        if (!armed) {
          return originals!.locationAssign(url);
        }
        void runFetch('location', resolveUrl(url), 'GET', undefined, currentNonce);
        return;
      },
      writable: true,
      configurable: true,
    });
  } catch {
      void 0;
  }
  try {
    Object.defineProperty(window.location, 'replace', {
      value: (url: string) => {
        if (!armed) {
          return originals!.locationReplace(url);
        }
        void runFetch('location', resolveUrl(url), 'GET', undefined, currentNonce);
        return;
      },
      writable: true,
      configurable: true,
    });
  } catch {
      void 0;
  }
  try {
    Object.defineProperty(window.location, 'href', {
      set(url: string) {
        if (!armed) {
          if (originals!.locationHref?.set) {
            originals!.locationHref.set.call(window.location, url);
          }
          return;
        }
        void runFetch('location', resolveUrl(url), 'GET', undefined, currentNonce);
      },
      get() {
        return originals?.locationHref?.get?.call(window.location) ?? window.location.href;
      },
      configurable: true,
    });
  } catch {
      void 0;
  }
}

function restoreLocation(): void {
  if (!originals) {
    return;
  }
  try {
    if (originals.locationAssignOwn && originals.locationAssignDesc) {
      Object.defineProperty(window.location, 'assign', originals.locationAssignDesc);
    } else {
      try { delete (window.location as { assign?: unknown }).assign; } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  try {
    if (originals.locationReplaceOwn && originals.locationReplaceDesc) {
      Object.defineProperty(window.location, 'replace', originals.locationReplaceDesc);
    } else {
      try { delete (window.location as { replace?: unknown }).replace; } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  try {
    if (originals.locationHrefOwn && originals.locationHref) {
      Object.defineProperty(window.location, 'href', originals.locationHref);
    } else if (!originals.locationHrefOwn) {
      try { delete (window.location as { href?: unknown }).href; } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function patchWindowOpen(): void {
  window.open = ((url?: string | URL) => {
    if (!armed) {
      return originals!.windowOpen(url);
    }
    const href = typeof url === 'string' ? url : url?.toString();
    void runFetch('window.open', resolveUrl(href), 'GET', undefined, currentNonce);
    return null;
  }) as typeof window.open;
}

function restoreWindowOpen(): void {
  if (!originals) {
    return;
  }
  try {
    if (originals.windowOpenOwn && originals.windowOpenDesc) {
      Object.defineProperty(window, 'open', originals.windowOpenDesc);
    } else {
      try { delete (window as { open?: unknown }).open; } catch { /* ignore */ }
    }
  } catch {
    void 0;
    try { window.open = originals.windowOpen; } catch { /* ignore */ }
  }
}

function patchNavigation(): void {
  try {
    const nav = (window as { navigation?: { addEventListener?: (type: string, cb: unknown) => void } }).navigation;
    if (nav?.addEventListener) {
      navigationListener = (event) => {
        if (!armed) {
          return;
        }
        const url = (event as { destination?: { url?: string } }).destination?.url;
        if (!url) {
          return;
        }
        try {
          if (new URL(url).origin !== window.location.origin) {
            return;
          }
        } catch {
      void 0;
          return;
        }
        try {
          (event as { preventDefault?: () => void }).preventDefault?.();
        } catch {
      void 0;
              }
        void runFetch('location', resolveUrl(url), 'GET', undefined, currentNonce);
      };
      nav.addEventListener('navigate', navigationListener);
    }
  } catch {
      void 0;
  }
}

function restoreNavigation(): void {
  try {
    const nav = (window as { navigation?: { removeEventListener?: (type: string, cb: unknown) => void } }).navigation;
    if (nav?.removeEventListener && navigationListener) {
      nav.removeEventListener('navigate', navigationListener);
    }
  } catch { /* ignore */ }
  navigationListener = undefined;
}

export function disarm(nonce?: string): void {
  if (nonce !== undefined && currentNonce !== nonce) {
    return;
  }
  if (originals) {
    restoreFormMethods();
    restoreLocation();
    restoreWindowOpen();
    restoreNavigation();
    restoreSubmitListener();
    restoreClickListener();
  }

  armed = false;
  currentNonce = undefined;
  originals = undefined;
  submitListener = undefined;
  clickListener = undefined;
  pendingRequestType = 'form-submit';
}

export function arm(nonce?: string): void {
  if (armed) {
    if (currentNonce === nonce) {
      return;
    }
    disarm(currentNonce);
  }
  originals = {
    formSubmit: HTMLFormElement.prototype.submit,
    formRequestSubmit: HTMLFormElement.prototype.requestSubmit,
    locationAssign: window.location.assign.bind(window.location),
    locationReplace: window.location.replace.bind(window.location),
    locationHref: Object.getOwnPropertyDescriptor(window.location, 'href'),
    locationAssignDesc: Object.getOwnPropertyDescriptor(window.location, 'assign'),
    locationReplaceDesc: Object.getOwnPropertyDescriptor(window.location, 'replace'),
    locationAssignOwn: Object.prototype.hasOwnProperty.call(window.location, 'assign'),
    locationReplaceOwn: Object.prototype.hasOwnProperty.call(window.location, 'replace'),
    locationHrefOwn: Object.prototype.hasOwnProperty.call(window.location, 'href'),
    windowOpen: window.open.bind(window),
    windowOpenDesc: Object.getOwnPropertyDescriptor(window, 'open'),
    windowOpenOwn: Object.prototype.hasOwnProperty.call(window, 'open'),
  };

  patchFormMethods();
  patchSubmitListener();
  patchClickListener();
  patchLocation();
  patchWindowOpen();
  patchNavigation();

  armed = true;
  currentNonce = nonce;

  window.postMessage({ type: CSV_INTERCEPT_ARMED_TYPE, nonce }, window.location.origin);

}

if (typeof window !== 'undefined') {
  window.addEventListener('message', (event: MessageEvent) => {
    if (event.origin !== '' && event.origin !== window.location.origin) {
      return;
    }
    if (event.source !== null && event.source !== window) {
      return;
    }
    const data = event.data as { type?: string; nonce?: string } | null;
    if (!data) {
      return;
    }
    if (data.type === SIGNAL_TYPE) {
      arm(data.nonce);
      return;
    }
    if (data.type === CSV_INTERCEPT_DISARM_TYPE) {
      disarm(data.nonce);
    }
  });
}

export { isArmed };

const defaultExport = { arm, disarm, isArmed };
export default defaultExport;
