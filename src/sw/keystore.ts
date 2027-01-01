import { openDB } from "idb/with-async-ittr";
import {
  fromByteArray as encodeBase64,
  toByteArray as decodeBase64,
} from "base64-js";
import { type IDBPDatabase } from "idb";

import { Integer } from "asn1js";
import {
  TimeStampReq,
  MessageImprint,
  TimeStampResp,
  PKIStatus,
  TSTInfo,
  Certificate,
  SignedData,
} from "pkijs";

type KeyPair = {
  public: string;
  private: string;
};

type IdSig = {
  id: string;
  sig?: string;
  keys?: KeyPair;
};

export type DataSignature = {
  hash: string;
  created: string;
  version: string;
  software: string;
  signature: string;
  publicKey: string;

  // optional TSA keys
  tsaUrl?: string;
  timeSignature?: string;
  timestampCert?: string;
};

// ====================================================================
export class KeyStore {
  dbname: string;
  mainStore: string;
  key: string;
  version: number;
  _ready: Promise<void>;
  db: IDBPDatabase | null = null;

  constructor({
    dbname = "_keystore",
    mainStore = "store",
    key = "id",
    version = 1,
  } = {}) {
    this.dbname = dbname;
    this.mainStore = mainStore;
    this.key = key;
    this.version = version;
    this._ready = this.init();
  }

  async init() {
    //let oldVersion = 0;

    this.db = await openDB(this.dbname, this.version, {
      upgrade: (db, oldV, _newV, _tx) => {
        //oldVersion = oldV;
        this._initDB(db, oldV);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      blocking: (e: any) => {
        if (!e || e.newVersion === null) {
          this.close();
        }
      },
    });
  }

  _initDB(db: IDBPDatabase, oldV: number /*, newV, tx*/) {
    if (!oldV) {
      db.createObjectStore(this.mainStore, { keyPath: this.key });
    }
  }

  async listAll() {
    await this._ready;
    return await this.db!.getAll(this.mainStore);
  }

  async get(name: string) {
    await this._ready;
    return await this.db!.get(this.mainStore, name);
  }

  async delete(name: string) {
    await this._ready;
    return this.db!.delete(this.mainStore, name);
  }

  async put(value: IdSig) {
    await this._ready;
    return await this.db!.put(this.mainStore, value);
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}

// must sign within 10 minutes of creation
const STAMP_DURATION = 1000 * 60 * 10;

// ====================================================================
export class Signer {
  softwareString: string;
  _store: KeyStore | null;
  cacheSig: boolean;

  constructor(softwareString: string, opts: { cacheSig?: boolean } = {}) {
    this._store = new KeyStore();
    this.softwareString = softwareString || "ArchiveWeb.page";
    this.cacheSig = opts.cacheSig || false;
  }

  close() {
    if (this._store) {
      this._store.close();
      this._store = null;
    }
  }

  async sign(
    string: string,
    created: Date,
    tsaUrl: string | null,
    stampDuration = STAMP_DURATION,
  ): Promise<DataSignature> {
    let keyPair: CryptoKeyPair;
    let keys = await this.loadKeys();

    const ecdsaImportParams = {
      name: "ECDSA",
      namedCurve: "P-384",
    };

    const extractable = true;
    const usage = ["sign", "verify"] as KeyUsage[];

    const ecdsaSignParams = {
      name: "ECDSA",
      hash: "SHA-256",
    };

    if (!keys) {
      keyPair = await crypto.subtle.generateKey(
        ecdsaImportParams,
        extractable,
        usage,
      );

      const privateKey = await crypto.subtle.exportKey(
        "pkcs8",
        keyPair.privateKey,
      );
      const publicKey = await crypto.subtle.exportKey(
        "spki",
        keyPair.publicKey,
      );
      keys = {
        private: encodeBase64(new Uint8Array(privateKey)),
        public: encodeBase64(new Uint8Array(publicKey)),
      };

      await this.saveKeys(keys);
    } else {
      const privateDecoded = decodeBase64(keys.private);
      const publicDecoded = decodeBase64(keys.public);

      const privateKey = await crypto.subtle.importKey(
        "pkcs8",
        privateDecoded,
        ecdsaImportParams,
        true,
        ["sign"],
      );
      const publicKey = await crypto.subtle.importKey(
        "spki",
        publicDecoded,
        ecdsaImportParams,
        true,
        ["verify"],
      );
      keyPair = { privateKey, publicKey };
    }

    let signature: string | null = this.cacheSig
      ? await this.loadSig(string)
      : null;

    if (!signature) {
      const data = new TextEncoder().encode(string);
      const signatureBuff = await crypto.subtle.sign(
        ecdsaSignParams,
        keyPair.privateKey,
        data,
      );
      signature = encodeBase64(new Uint8Array(signatureBuff));
      await this.saveSig(string, signature);
    }

    let timeSignature = undefined;
    let timestampCert = undefined;

    if (tsaUrl) {
      try {
        ({ timeSignature, timestampCert } = await this.timestampSign(
          tsaUrl,
          signature,
          created,
          stampDuration,
        ));
      } catch (e) {
        console.error("Error creating TSA sign", e);
        tsaUrl = null;
      }
    }

    // matching order in authsign
    return {
      hash: string,
      created: created.toISOString(),
      version: "0.1.0",
      software: this.softwareString,
      signature,
      publicKey: keys.public,
      tsaUrl: tsaUrl ?? undefined,
      timeSignature,
      timestampCert,
    };
  }

  async saveSig(id: string, sig: string) {
    return await this._store!.put({ id, sig });
  }

  async loadSig(id: string): Promise<string> {
    const res = await this._store!.get(id);
    return res?.sig;
  }

  async saveKeys(keys: KeyPair, id = "_userkey") {
    return await this._store!.put({ id, keys });
  }

  async loadKeys(id = "_userkey"): Promise<KeyPair | null> {
    const res = await this._store!.get(id);
    return res?.keys;
  }

  private async timestampSign(
    tsaUrl: string,
    text: string,
    created: Date,
    duration: number,
  ) {
    const data = new TextEncoder().encode(text);

    const nonce = crypto.getRandomValues(new Uint8Array(8));
    nonce[0] &= 0x7f;

    const request = new TimeStampReq({
      version: 1,
      messageImprint: await MessageImprint.create("SHA-256", data),
      nonce: new Integer({ valueHex: nonce }),
      certReq: true,
    });

    const response = await fetch(tsaUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/timestamp-query",
      },
      body: new Uint8Array(request.toSchema().toBER()),
    });

    if (!response.ok) {
      throw new Error("Invalid TSA Response: " + response.status);
    }

    const buffer = await response.arrayBuffer();

    const tsResp = TimeStampResp.fromBER(buffer);

    // 1. Check that the TSA actually granted the timestamp (0 = granted, 1 = grantedWithMods)
    const status = tsResp.status.status;
    if (status !== PKIStatus.granted && status !== PKIStatus.grantedWithMods) {
      throw new Error(`TSA rejected request with status: ${status}`);
    }

    if (!tsResp.timeStampToken) {
      throw new Error("Response does not contain a timeStampToken");
    }

    // full SIG
    const timeSignature = encodeBase64(new Uint8Array(buffer));

    // get certs as PEM
    const signedData = new SignedData({
      schema: tsResp.timeStampToken.content,
    });

    let timestampCert = "";

    if (signedData.certificates) {
      for (const cert of signedData.certificates) {
        if (cert instanceof Certificate) {
          timestampCert += this.certToPem(cert);
        }
      }
    }

    // verify timestamp range
    const tstInfoBuff = signedData.encapContentInfo.eContent!.getValue();
    const tstInfo = TSTInfo.fromBER(tstInfoBuff);

    const timestamp = tstInfo.genTime.getTime();
    const createdTime = created.getTime() - 1000;
    const endTime = createdTime + duration;

    if (timestamp < createdTime || timestamp > endTime) {
      throw new Error(
        `Signed TS ${tstInfo.genTime.toISOString()} outside duration of ${created.toISOString()} to ${new Date(
          endTime,
        ).toISOString()}`,
      );
    }

    return {
      timeSignature,
      timestampCert,
    };
  }

  private certToPem(cert: Certificate) {
    const derBytes = new Uint8Array(cert.toSchema().toBER(false));
    const b64text = encodeBase64(derBytes);
    const lines = [];
    // break into 64-char lines for PEM
    for (let i = 0; i < b64text.length; i += 64) {
      lines.push(b64text.slice(i, i + 64));
    }
    return `-----BEGIN CERTIFICATE-----\n${lines.join(
      "\n",
    )}\n-----END CERTIFICATE-----`;
  }
}
