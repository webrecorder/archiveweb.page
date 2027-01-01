/*eslint-env node */

import { Recorder } from "../recorder";

import path from "path";
import fs from "fs";
import mime from "mime-types";
import {
  nativeImage,
  type BrowserWindow,
  type Debugger,
  type WebContents,
} from "electron";
import { type ArchivePrefs } from "../types";

const DEBUG = false;

const PROXY_URL = "https://proxy.archiveweb.page/";

type ElectronRecorderInit = {
  recWC: WebContents;
  appWC: WebContents;
  collId: string;
  staticPrefix: string;
  recWindow: BrowserWindow;
  popup: BrowserWindow | null;
  autorun: boolean;
  userAgent: string;
  prefs: ArchivePrefs;
};

// ===========================================================================
class ElectronRecorder extends Recorder {
  appWC: WebContents;
  recWC: WebContents;
  frameWC: WebContents;

  recWindow: BrowserWindow;
  debugger: Debugger;
  popup: BrowserWindow | null;

  favicons: string[] = [];

  autorun: boolean;

  shutdownPromise: Promise<void>;
  private _shutdownResolve: (() => void) | null = null;

  constructor({
    recWC,
    appWC,
    collId,
    staticPrefix,
    recWindow,
    popup,
    autorun,
    userAgent,
    prefs,
  }: ElectronRecorderInit) {
    super();
    this.appWC = appWC;
    this.collId = collId;
    this.popup = popup;

    // @ts-expect-error - TS2339 - Property 'staticPrefix' does not exist on type 'ElectronRecorder'.
    this.staticPrefix = staticPrefix;

    this.recWC = recWC;
    this.debugger = recWC.debugger;

    this.recWindow = recWindow;
    this.frameWC = recWindow.webContents;

    this.flatMode = true;

    this.autorun = autorun;

    this.prefs = prefs;

    this.defaultFetchOpts.headers = {
      "User-Agent": userAgent,
    };

    this.shutdownPromise = new Promise(
      (resolve) => (this._shutdownResolve = resolve),
    );

    this.recWC.on("did-navigate", (event, url) => {
      this.didNavigateInitPage(url);
    });

    this.appWC.on("ipc-message", (event, channel, size) => {
      if (channel === "inc-size") {
        // @ts-expect-error - TS2339 - Property 'sizeNew' does not exist on type 'ElectronRecorder'.
        this.sizeNew += size;
        // @ts-expect-error - TS2339 - Property '_cacheSessionNew' does not exist on type 'ElectronRecorder'.
        this._cacheSessionNew += size;
      }
    });

    this.debugger.on("detach", (event, reason) => {
      console.log("detached", reason);
      this._stop();
    });

    this.debugger.on("message", (event, message, params, sessionId) => {
      if (DEBUG) {
        console.log(" <= ", message);
      }
      const sessions = sessionId ? [sessionId] : [];
      this.processMessage(message, params, sessions);
    });

    this.recWC.on("page-favicon-updated", (event, favicons) => {
      this.favicons = favicons || [];

      for (const icon of favicons) {
        this.doAsyncFetch({ url: icon }, null);
      }

      if (favicons.length && !this.pageInfo.favIconUrl) {
        this.pageInfo.favIconUrl = favicons[0];
      }
    });
  }

  override async initOpts() {
    // nop
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  override async resizeImage(
    payload: Buffer,
    width: number,
    height: number,
  ): Promise<Uint8Array> {
    const image = nativeImage.createFromBuffer(payload);

    const quality = "best";
    const resized = image.resize({ width, height, quality });

    return new Uint8Array(resized.toPNG());
  }

  override async printToPDF(): Promise<Uint8Array> {
    return new Uint8Array(
      await this.recWC.printToPDF({ printBackground: true }),
    );
  }

  async shutdown() {
    await this.detach();
    this.recWindow.destroy();
    if (this._shutdownResolve) {
      this._shutdownResolve();
    }
  }

  // @ts-expect-error - TS7006 - Parameter 'path' implicitly has an 'any' type.
  getExternalInjectURL(path) {
    return PROXY_URL + path;
  }

  // Electron seems to not always pass through Page.frameNavigated events, so handle via 'did-navigate' instead
  // @ts-expect-error - TS7006 - Parameter 'url' implicitly has an 'any' type.
  didNavigateInitPage(url) {
    if (!this.running || url === "about:blank") {
      return;
    }

    // @ts-expect-error - TS2339 - Property 'nextFrameId' does not exist on type 'ElectronRecorder'.
    if (this.nextFrameId) {
      // @ts-expect-error - TS2339 - Property 'nextFrameId' does not exist on type 'ElectronRecorder'. | TS2339 - Property 'frameId' does not exist on type 'ElectronRecorder'.
      if (this.nextFrameId != this.frameId) {
        // @ts-expect-error - TS2339 - Property 'historyMap' does not exist on type 'ElectronRecorder'.
        this.historyMap = {};
      }

      // @ts-expect-error - TS2339 - Property 'frameId' does not exist on type 'ElectronRecorder'. | TS2339 - Property 'nextFrameId' does not exist on type 'ElectronRecorder'.
      this.frameId = this.nextFrameId;
      // @ts-expect-error - TS2339 - Property 'nextFrameId' does not exist on type 'ElectronRecorder'.
      this.nextFrameId = null;
    }

    this.favicons = [];
    this._initNewPage(url, "");
  }

  initPage(/*params, sessions*/) {
    // not called consistently, so just using didNavigateInitPage
    return false;
  }

  // @ts-expect-error - TS7006 - Parameter 'method' implicitly has an 'any' type. | TS7006 - Parameter 'params' implicitly has an 'any' type. | TS7006 - Parameter 'sessions' implicitly has an 'any' type.
  async processMessage(method, params, sessions) {
    if (await super.processMessage(method, params, sessions)) {
      return true;
    }

    switch (method) {
      case "Page.frameStartedLoading":
        // @ts-expect-error - TS2339 - Property 'nextFrameId' does not exist on type 'ElectronRecorder'.
        this.nextFrameId = params.frameId;
        break;

      case "Page.frameStoppedLoading":
        // @ts-expect-error - TS2339 - Property 'nextFrameId' does not exist on type 'ElectronRecorder'.
        this.nextFrameId = null;
        break;
    }
  }

  // @ts-expect-error - TS7006 - Parameter 'params' implicitly has an 'any' type. | TS7006 - Parameter 'sessions' implicitly has an 'any' type.
  async handlePaused(params, sessions) {
    if (!params.request.url.startsWith(PROXY_URL)) {
      return await super.handlePaused(params, sessions);
    }

    this.removeReqResp(params.networkId || params.requestId);

    //console.log(params.request.method + " " + params.request.url);
    const headers = new Headers(params.request.headers);

    // try serve static file from app dir
    let filename = params.request.url.slice(PROXY_URL.length).split("?", 1)[0];
    filename = filename.split("#", 1)[0];

    let ext = path.extname(filename);
    if (!ext) {
      ext = ".html";
      filename += ext;
    }

    // @ts-expect-error - TS2339 - Property 'staticPrefix' does not exist on type 'ElectronRecorder'.
    const fullPath = path.join(this.staticPrefix, filename);

    const data = await fs.promises.readFile(fullPath);

    const base64Str = data.toString("base64");

    const responseHeaders: { name: string; value: string }[] = [];

    const origin = headers.get("origin");

    const mimeType = mime.contentType(ext);

    console.log("PROXY (not recording): " + fullPath);

    if (origin) {
      responseHeaders.push({
        name: "Access-Control-Allow-Origin",
        value: origin,
      });
    }

    if (mimeType) {
      responseHeaders.push({ name: "Content-Type", value: mimeType });
    }

    try {
      await this.send(
        "Fetch.fulfillRequest",
        // @ts-expect-error - TS2345 - Argument of type '{ requestId: any; responseCode: number; responseHeaders: never[]; body: string; }' is not assignable to parameter of type 'null | undefined'.
        {
          requestId: params.requestId,
          responseCode: 200,
          responseHeaders: responseHeaders,
          body: base64Str,
        },
        sessions,
      );
    } catch (e) {
      console.warn(e);
    }
  }

  _doDetach() {
    try {
      this.debugger.detach();
    } catch (e) {
      console.warn(e);
    }

    return Promise.resolve();
  }

  _doAttach() {
    this.debugger.attach("1.3");
    // @ts-expect-error - TS2551 - Property 'started' does not exist on type 'ElectronRecorder'. Did you mean 'start'?
    this.started = this.start();

    // @ts-expect-error - TS2551 - Property 'started' does not exist on type 'ElectronRecorder'. Did you mean 'start'?
    return this.started;
  }

  _doStop() {
    // send msg
    this.doUpdateStatus();
  }

  doUpdateStatus() {
    const stats = this.getStatusMsg();
    //console.log(stats);
    if (this.frameWC) {
      this.frameWC.send("stats", stats);
    }
    if (this.popup?.webContents) {
      this.popup.webContents.send("popup", stats);
    }
  }

  getFavIcon() {
    return this.favicons?.length ? this.favicons[0] : null;
  }

  // @ts-expect-error - TS7006 - Parameter 'data' implicitly has an 'any' type.
  _doAddResource(data) {
    // if (data.url.startsWith(PROXY_URL)) {
    //   return 0;
    // }

    //console.log("res", data.url);

    // size updated asynchronously via 'inc-size' event
    this.appWC.send("add-resource", data, this.collId);
    return 0;
  }

  _doAddPage() {
    this.appWC.send("add-page", this.pageInfo, this.collId);
  }

  // @ts-expect-error - TS7006 - Parameter 'totalSize' implicitly has an 'any' type. | TS7006 - Parameter 'writtenSize' implicitly has an 'any' type.
  _doIncSizes(totalSize, writtenSize) {
    this.appWC.send("inc-sizes", totalSize, writtenSize, this.collId);
  }

  // @ts-expect-error - TS7006 - Parameter 'method' implicitly has an 'any' type. | TS7006 - Parameter 'params' implicitly has an 'any' type. | TS7006 - Parameter 'promise' implicitly has an 'any' type.
  _doSendCommand(method, params, promise) {
    if (DEBUG) {
      console.log(" => ", method, params);
    }
    try {
      const p = this.debugger.sendCommand(method, params);
      return promise ? promise : p;
    } catch (e) {
      console.warn(e);
    }
  }

  // @ts-expect-error - TS7006 - Parameter 'method' implicitly has an 'any' type. | TS7006 - Parameter 'params' implicitly has an 'any' type. | TS7006 - Parameter 'sessionId' implicitly has an 'any' type.
  _doSendCommandFlat(method, params, sessionId) {
    try {
      return this.debugger.sendCommand(method, params, sessionId);
    } catch (e) {
      console.warn(e);
    }
  }
}

export { ElectronRecorder };
