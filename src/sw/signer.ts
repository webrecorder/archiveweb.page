//import { deleteDB } from "idb";
import { fromByteArray as encodeBase64 } from "base64-js";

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

import { getLocalOption, KVStore } from "../localstorage";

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

// must sign within 10 minutes of creation
const STAMP_DURATION = 1000 * 60 * 10;

// ====================================================================
export class Signer {
  softwareString: string;
  private readonly store = new KVStore<CryptoKeyPair>("signkeypair");

  constructor(softwareString: string) {
    this.softwareString = softwareString || "ArchiveWeb.page";

    //deleteDB("_keystore").catch(() => console.log("Delete old db failed"));
  }

  close() {
    if (this.store) {
      this.store.close();
    }
  }

  async sign(
    string: string,
    created: Date,
    tsaUrl: string | null,
    stampDuration = STAMP_DURATION,
  ): Promise<DataSignature> {
    // Data Signing

    let keyPair = await this.loadKeys();

    if (!keyPair) {
      const ecdsaImportParams = {
        name: "ECDSA",
        namedCurve: "P-384",
      };

      const extractable = false;
      const usage = ["sign", "verify"] as KeyUsage[];

      keyPair = await crypto.subtle.generateKey(
        ecdsaImportParams,
        extractable,
        usage,
      );

      await this.saveKeys(keyPair);
    }

    const ecdsaSignParams = {
      name: "ECDSA",
      hash: "SHA-384",
    };

    const data = new TextEncoder().encode(string);
    const signatureBuff = await crypto.subtle.sign(
      ecdsaSignParams,
      keyPair.privateKey,
      data,
    );
    const signature = encodeBase64(new Uint8Array(signatureBuff));

    const publicKey = await this.exportPublicKey(keyPair);

    // TSA Signing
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
      publicKey,
      tsaUrl: tsaUrl ?? undefined,
      timeSignature,
      timestampCert,
    };
  }

  async exportPublicKey(keyPair: CryptoKeyPair) {
    const publicKeyRaw = await crypto.subtle.exportKey(
      "spki",
      keyPair.publicKey,
    );

    return encodeBase64(new Uint8Array(publicKeyRaw));
  }

  async saveKeys(keyPair: CryptoKeyPair) {
    return await this.store.set("keypair", keyPair);
  }

  async loadKeys(): Promise<CryptoKeyPair | undefined> {
    return await this.store.get("keypair");
  }

  async timestampSign(
    tsaUrl: string,
    text: string,
    created: Date,
    duration = STAMP_DURATION,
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

    const corsProxy = await getLocalOption("corsProxy");
    const url = (corsProxy ?? "") + tsaUrl;

    const response = await fetch(url, {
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
