// The thread of the page in which programs are checked and run. The page stops a program by ending the thread.
import { Session, type Order, type Said } from "../session.ts";
import { setFiles } from "./disk.ts";

declare const self: { onmessage: (event: { data: Order }) => void; postMessage: (said: Said | { kind: "ready" }) => void };

const session = new Session((said) => self.postMessage(said), setFiles);
// The library is read once, and it takes a moment: before the first program is asked for.
new Session(() => {}, setFiles).take({ kind: "play", mode: "run", entry: "main.synd", files: { "main.synd": 'main\n\tprint "{[1, 2]} {1.5}"\n' } });
self.onmessage = ({ data }) => session.take(data);
self.postMessage({ kind: "ready" });
