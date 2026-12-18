import {decodeGzipText} from "../src/gzip";
import {ServiceAssembly, digest, type ServiceRequest} from "../src/service";

// Relay probes inspect outgoing attempts. Production wallets only read replies.
export class RequestAssembly extends ServiceAssembly {
  override add(author: string, part: Parameters<ServiceAssembly["add"]>[1]) {
    const data = this.assemble(author, part);
    if (!data) return;
    const end = data.indexOf(10);
    if (end < 1 || end > 1024) throw new Error("Invalid request header.");
    const decoder = new TextDecoder("utf-8", {fatal:true});
    const header = JSON.parse(decoder.decode(data.subarray(0, end)));
    const body = data.subarray(end + 1);
    const payload = body[0] === 0x1f ? decodeGzipText(body, 8 << 20) : decoder.decode(body);
    if (digest(payload) !== header.digest) throw new Error("Request digest mismatch.");
    return {...header, payload} as ServiceRequest;
  }
}
