import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import forge from "node-forge";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CERT_DIR = path.join(ROOT, "data", "certs");

export function findLanIpv4Addresses() {
  const addresses = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.internal || entry.family !== "IPv4" || !isPrivateIpv4(entry.address)) continue;
      addresses.push(entry.address);
    }
  }
  return [...new Set(addresses)].sort((a, b) => ipPriority(a) - ipPriority(b));
}

export function setupLanIos({
  ip = "",
  httpsPort = Number(process.env.HTTPS_PORT || 3443),
  certDir = DEFAULT_CERT_DIR,
} = {}) {
  const detected = findLanIpv4Addresses();
  const primaryIp = String(ip || detected[0] || "").trim();
  if (!isPrivateIpv4(primaryIp)) {
    throw new Error("没有找到可用的局域网 IPv4；请使用 --ip 192.168.x.x 明确指定");
  }
  const lanIps = [...new Set([primaryIp, ...detected])];
  fs.mkdirSync(certDir, { recursive: true });

  const caCertFile = path.join(certDir, "ca-cert.pem");
  const caKeyFile = path.join(certDir, "ca-key.pem");
  const caDerFile = path.join(certDir, "clone-chat-ca.cer");
  const serverCertFile = path.join(certDir, "server-cert.pem");
  const serverKeyFile = path.join(certDir, "server-key.pem");
  const metadataFile = path.join(certDir, "lan-ios.json");

  const ca = loadOrCreateCa(caCertFile, caKeyFile);
  writePrivateFile(caCertFile, forge.pki.certificateToPem(ca.cert), false);
  writePrivateFile(caKeyFile, forge.pki.privateKeyToPem(ca.key), true);
  const caDer = forge.asn1.toDer(forge.pki.certificateToAsn1(ca.cert)).getBytes();
  fs.writeFileSync(caDerFile, Buffer.from(caDer, "binary"));

  const leaf = createServerCertificate(ca, lanIps);
  writePrivateFile(serverCertFile, forge.pki.certificateToPem(leaf.cert), false);
  writePrivateFile(serverKeyFile, forge.pki.privateKeyToPem(leaf.key), true);

  const metadata = {
    generatedAt: new Date().toISOString(),
    primaryIp,
    lanIps,
    httpsPort,
    httpsUrl: `https://${primaryIp}:${httpsPort}`,
    caDownloadUrl: `http://${primaryIp}:${Number(process.env.PORT || 3000)}/local-ca.cer`,
    certificateNotAfter: leaf.cert.validity.notAfter.toISOString(),
  };
  fs.writeFileSync(metadataFile, JSON.stringify(metadata, null, 2), "utf8");
  return { ...metadata, certDir, caCertFile, caDerFile, serverCertFile, serverKeyFile };
}

export function createCertificateBundle({ ips = ["192.168.1.10"] } = {}) {
  const ca = createCa();
  const leaf = createServerCertificate(ca, ips);
  return { ca, leaf };
}

function loadOrCreateCa(certFile, keyFile) {
  try {
    if (!fs.existsSync(certFile) || !fs.existsSync(keyFile)) return createCa();
    const cert = forge.pki.certificateFromPem(fs.readFileSync(certFile, "utf8"));
    const key = forge.pki.privateKeyFromPem(fs.readFileSync(keyFile, "utf8"));
    if (cert.validity.notAfter.getTime() < Date.now() + 365 * 24 * 60 * 60_000) return createCa();
    return { cert, key };
  } catch {
    return createCa();
  }
}

function createCa() {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serialNumber();
  cert.validity.notBefore = new Date(Date.now() - 24 * 60 * 60_000);
  cert.validity.notAfter = new Date(Date.now() + 10 * 365 * 24 * 60 * 60_000);
  const attrs = [{ name: "commonName", value: "Clone Chat Local CA" }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: "basicConstraints", cA: true },
    { name: "keyUsage", keyCertSign: true, cRLSign: true, digitalSignature: true },
    { name: "subjectKeyIdentifier" },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { cert, key: keys.privateKey };
}

function createServerCertificate(ca, ips) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serialNumber();
  cert.validity.notBefore = new Date(Date.now() - 24 * 60 * 60_000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 24 * 60 * 60_000);
  cert.setSubject([{ name: "commonName", value: String(ips[0] || "clone-chat.local") }]);
  cert.setIssuer(ca.cert.subject.attributes);
  const altNames = [
    { type: 2, value: "localhost" },
    { type: 2, value: "clone-chat.local" },
    ...[...new Set(["127.0.0.1", ...ips])].map((value) => ({ type: 7, ip: value })),
  ];
  cert.setExtensions([
    { name: "basicConstraints", cA: false },
    { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
    { name: "extKeyUsage", serverAuth: true },
    { name: "subjectAltName", altNames },
    { name: "subjectKeyIdentifier" },
    { name: "authorityKeyIdentifier", keyIdentifier: ca.cert.generateSubjectKeyIdentifier().getBytes() },
  ]);
  cert.sign(ca.key, forge.md.sha256.create());
  return { cert, key: keys.privateKey };
}

function writePrivateFile(file, content, privateKey) {
  fs.writeFileSync(file, content, { encoding: "utf8", mode: privateKey ? 0o600 : 0o644 });
}

function serialNumber() {
  let hex = forge.util.bytesToHex(forge.random.getBytesSync(16));
  if (parseInt(hex[0], 16) >= 8) hex = `0${hex}`;
  return hex;
}

function isPrivateIpv4(value) {
  const text = String(value || "");
  return /^10\./.test(text)
    || /^192\.168\./.test(text)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(text);
}

function ipPriority(value) {
  if (/^192\.168\./.test(value)) return 0;
  if (/^10\./.test(value)) return 1;
  return 2;
}

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--ip") result.ip = argv[++i];
    else if (argv[i] === "--https-port") result.httpsPort = Number(argv[++i]);
    else if (!argv[i].startsWith("-") && isPrivateIpv4(argv[i]) && !result.ip) result.ip = argv[i];
  }
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try {
    const result = setupLanIos(parseArgs(process.argv.slice(2)));
    console.log(`iOS 局域网 HTTPS 已配置: ${result.httpsUrl}`);
    console.log(`iPhone 证书下载地址: ${result.caDownloadUrl}`);
  } catch (error) {
    console.error(error.message || error);
    process.exitCode = 1;
  }
}
