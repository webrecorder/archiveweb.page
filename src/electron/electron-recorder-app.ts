/*eslint-env node */

import {
  app,
  session,
  BrowserWindow,
  ipcMain,
  dialog,
  type HandlerDetails,
  type WindowOpenHandlerResponse,
  type WebContents,
  net,
} from "electron";
import { ElectronRecorder } from "./electron-recorder";

import {
  ElectronReplayApp,
  STATIC_PREFIX,
} from "replaywebpage/src/electron/replay-app";

import path from "path";

import { unusedFilenameSync } from "unused-filename";
import { ArchivePrefs } from "../types";

app.commandLine.appendSwitch("disable-features", "CrossOriginOpenerPolicy");

// ===========================================================================
export class ElectronRecorderApp extends ElectronReplayApp {
  userAgent = "";
  recorders = new Map<number, ElectronRecorder>();

  get mainWindowWebPreferences() {
    return {
      plugins: true,
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: false,
    };
  }

  override registerProtocolHandlers() {}

  onAppReady() {
    const sesh = session.defaultSession;

    ipcMain.on("start-rec", (event, opts) => {
      this.createRecordWindow(opts);
    });

    sesh.webRequest.onHeadersReceived((details, callback) => {
      const { url, responseHeaders, method } = details;

      // Allow access to Browsertrix APIs
      if (url.indexOf("/api") >= 0 && responseHeaders) {
        let { statusLine } = details;

        if (method === "OPTIONS") {
          statusLine = "HTTP/1.1 200 OK";
          responseHeaders["Access-Control-Allow-Headers"] = [
            "Authorization, Content-Type",
          ];
          responseHeaders["Access-Control-Allow-Methods"] = ["GET, PUT, POST"];
        }
        responseHeaders["Access-Control-Allow-Origin"] = ["*"];
        callback({ responseHeaders, statusLine });
      } else {
        callback({ responseHeaders });
      }
    });

    sesh.on("will-download", (event, item, webContents) => {
      const origFilename = item.getFilename();

      console.log(`will-download: ${origFilename}`);

      item.setSavePath(
        unusedFilenameSync(path.join(app.getPath("downloads"), origFilename)),
      );

      ipcMain.on("dlcancel:" + origFilename, () => {
        console.log(
          `Canceled download for ${origFilename} to ${item.getSavePath()}`,
        );
        item.cancel();
      });

      item.on("updated", (_, state) => {
        const filename = item.getSavePath();

        const dlprogress = {
          filename,
          origFilename,
          currSize: item.getReceivedBytes(),
          totalSize: item.getTotalBytes(),
          startTime: item.getStartTime(),
          state,
        };

        try {
          webContents.send("download-progress", dlprogress);
        } catch (e) {
          console.log("download update failed", e);
        }
      });

      item.once("done", (event, state) => {
        const dlprogress = {
          origFilename,
          state,
        };
        try {
          webContents.send("download-progress", dlprogress);
        } catch (e) {
          console.log("download update failed", e);
        }
      });
    });

    super.onAppReady();

    if (this.origUA) {
      this.userAgent = this.origUA.replace(/ Electron[^\s]+/, "");
      app.userAgentFallback = this.userAgent;
    }
  }

  get mainWindowUrl() {
    return "index.html";
  }

  createMainWindow(argv: string[]) {
    const theWindow = super.createMainWindow(argv);

    theWindow.on("close", (event) => {
      if (this.recorders.size) {
        event.preventDefault();
        this.handleClose(theWindow);
        return false;
      }
    });

    return theWindow;
  }

  async handleClose(theWindow: BrowserWindow) {
    const res = await dialog.showMessageBox(theWindow, {
      type: "question",
      buttons: ["Cancel", "Stop Archiving and Quit"],
      defaultId: 1,
      cancelId: 0,
      title: "Stop Archiving and Quit",
      message: `There are still ${this.recorders.size} active archiving sessions. Stop all and quit?`,
    });

    // not closing
    if (!res.response) {
      return;
    }

    const promises = [];

    for (const rec of this.recorders.values()) {
      promises.push(rec.shutdownPromise);
      rec.recWindow.close();
    }

    await Promise.all(promises);

    app.exit(0);
  }

  createRecordWindow({
    url = "",
    collId = "",
    startRec = true,
    autorun = false,
    prefs = new ArchivePrefs(),
  } = {}) {
    const recWindow = new BrowserWindow({
      width: this.screenSize.width,
      height: this.screenSize.height,
      //isMaximized: true,
      show: true,
      webPreferences: {
        contextIsolation: true,
        webviewTag: true,
        preload: path.join(__dirname, "rec-preload.js"),
      },
    });

    recWindow.webContents.on("did-attach-webview", (event, contents) => {
      this.initRecorder(
        recWindow,
        contents,
        url,
        collId,
        startRec,
        autorun,
        prefs,
      );
    });

    recWindow.loadURL(STATIC_PREFIX + "rec-window.html");

    return recWindow;
  }

  async initRecorder(
    recWindow: BrowserWindow,
    recWebContents: WebContents,
    url: string,
    collId: string,
    startRec: boolean,
    autorun: boolean,
    prefs: ArchivePrefs,
  ) {
    const id = recWebContents.id;

    const recorder = new ElectronRecorder({
      recWC: recWebContents,
      appWC: this.mainWindow!.webContents,
      recWindow,
      collId,
      autorun,
      popup: null,
      staticPrefix: this.staticContentPath,
      userAgent: this.userAgent,
      prefs,
    });

    recWindow.on("close", (event) => {
      console.log("closing...");
      event.preventDefault();
      recorder.shutdown().then(() => {
        this.recorders.delete(id);
      });
    });

    const newWinContents = recWindow.webContents;

    newWinContents.setWindowOpenHandler((details: HandlerDetails) => {
      const { url } = details;
      if (url.startsWith(STATIC_PREFIX)) {
        this.mainWindow!.loadURL(url);
        this.mainWindow!.show();
        return { action: "deny" };
      }

      return { action: "allow" };
    });

    ipcMain.on("popup-msg-" + id, async (event, msg) => {
      switch (msg.type) {
        case "startRecording":
          await recorder.attach();
          recWebContents.reload();
          break;

        case "stopRecording":
          await recorder.detach();
          break;

        case "toggleBehaviors":
          await recorder.toggleBehaviors();
          break;
      }
    });

    recWebContents.setWindowOpenHandler(
      (details: HandlerDetails): WindowOpenHandlerResponse => {
        const { url } = details;
        return {
          action: "allow",
          outlivesOpener: true,
          createWindow: () => {
            const win = this.createRecordWindow({
              url,
              collId,
              startRec,
              prefs,
            });
            return win.webContents;
          },
        };
      },
    );

    recWebContents.on("destroyed", () => {
      this.recorders.delete(id);
    });

    //await recWebContents.loadURL("about:blank");

    recWebContents.navigationHistory.clear();

    this.recorders.set(id, recorder);
    if (startRec) {
      await recorder.attach();
    } else {
      newWinContents.send("stats", {
        type: "status",
        recording: false,
        collId,
        pageUrl: url,
      });
    }

    if (process.env.NODE_ENV === "development") {
      //recWebContents.openDevTools();
    }

    try {
      recWebContents.loadURL(url);
    } catch (e) {
      console.warn("Load Failed", e);
    }
  }

  async proxyLive(request: Request): Promise<Response> {
    const { method } = request;
    let { url } = request;
    const PROXY_URL = __CORS_PROXY__;

    if (url.startsWith(PROXY_URL)) {
      url = url.slice(PROXY_URL.length);
      request = new Request(url, request);
    }

    let response;

    try {
      response = await net.fetch(request, {
        bypassCustomProtocolHandlers: true,
      });
    } catch (e) {
      console.warn("fetch failed for: " + url, e);
      return new Response("", { status: 502 });
    }
    const data = method === "HEAD" ? null : response.body;
    const status = response.status;

    return new Response(data, { status, headers: response.headers });
  }
}
