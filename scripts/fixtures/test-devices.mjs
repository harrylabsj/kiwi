// Disposable software authenticators. Only for local Runtime integration tests.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

export function testDevices(origin) {
  function testCredential(options) {
    const device = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const raw = randomBytes(24);
    const credentialId = raw.toString("base64url");
    const jwk = device.publicKey.export({ format: "jwk" });
    const cose = isoCBOR.encode(
      new Map([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x, "base64url")],
        [-3, Buffer.from(jwk.y, "base64url")],
      ]),
    );
    const build = (verified = true) => {
      const authData = Buffer.alloc(55);
      createHash("sha256").update(options.rp.id).digest().copy(authData);
      authData[32] = verified ? 0x45 : 0x41;
      authData.writeUInt16BE(raw.length, 53);
      const attestation = isoCBOR.encode(
        new Map([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", Buffer.concat([authData, raw, cose])],
        ]),
      );
      const clientData = Buffer.from(
        JSON.stringify({
          type: "webauthn.create",
          origin,
          challenge: options.challenge,
          crossOrigin: false,
        }),
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: clientData.toString("base64url"),
          attestationObject: Buffer.from(attestation).toString("base64url"),
          transports: ["internal"],
        },
      };
    };
    return { device, credentialId, build };
  }

  let signatureCounter = 0;
  function signChallenge(options, device, credentialId, flags = 5) {
    const clientData = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: options.challenge,
        origin,
        crossOrigin: false,
      }),
    );
    const authenticator = Buffer.alloc(37);
    createHash("sha256").update(options.rp_id).digest().copy(authenticator);
    authenticator[32] = flags;
    authenticator.writeUInt32BE(++signatureCounter, 33);
    const assertion = {
      credential_id: credentialId,
      client_data_json: clientData.toString("base64url"),
      authenticator_data: authenticator.toString("base64url"),
      signature: sign(
        "sha256",
        Buffer.concat([authenticator, createHash("sha256").update(clientData).digest()]),
        device.privateKey,
      ).toString("base64url"),
    };
    return assertion;
  }

  return { testCredential, signChallenge };
}
