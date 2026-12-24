/* Module worker: checks the IPA and builds the archive off the main thread. */
import { OUTPUT_NAME, PackError, buildPsarc, inspectIpa } from "./packer.js";

let current = null; // {file, plan} of the last valid IPA

/* Writes into the file the user picked (Chrome, Edge). */
async function pickedFileSink(handle) {
  const stream = await handle.createWritable();
  return {
    write: (bytes) => stream.write(bytes),
    finish: async () => {
      await stream.close();
      return null;
    },
    abort: () => stream.abort(),
  };
}

/* Writes into the browser's private storage; the page then offers a download. */
async function privateStorageSink(size) {
  if (!navigator.storage?.getDirectory) {
    throw new PackError("This browser cannot store a file this large.", "Use a current Chrome, Edge, Firefox or Safari.");
  }
  let root;
  try {
    root = await navigator.storage.getDirectory();
  } catch {
    throw new PackError("The browser does not allow storage here.", "Leave private browsing, or use Chrome or Edge.");
  }
  await root.removeEntry(OUTPUT_NAME).catch(() => {});
  const { quota = Infinity, usage = 0 } = await navigator.storage.estimate();
  if (quota - usage < size) {
    throw new PackError("The browser does not have enough free storage for the archive.", "Free some disk space, or use Chrome or Edge.");
  }
  const handle = await root.getFileHandle(OUTPUT_NAME, { create: true });
  const access = await handle.createSyncAccessHandle();
  let at = 0;
  return {
    write: async (bytes) => {
      for (let done = 0; done < bytes.length; ) {
        const written = access.write(bytes.subarray(done), { at });
        if (!written) throw new PackError("The disk is full.", "Free some space and try again.");
        done += written;
        at += written;
      }
    },
    finish: async () => {
      access.flush();
      access.close();
      return handle.getFile();
    },
    abort: async () => {
      access.close();
      await root.removeEntry(OUTPUT_NAME).catch(() => {});
    },
  };
}

async function build(handle, id) {
  const { file, plan } = current;
  const sink = handle ? await pickedFileSink(handle) : await privateStorageSink(plan.size);
  try {
    const report = await buildPsarc(file, plan, sink.write, (fraction) => {
      self.postMessage({ type: "progress", id, fraction });
    });
    return { report, output: await sink.finish() };
  } catch (error) {
    await Promise.resolve(sink.abort()).catch(() => {});
    throw error;
  }
}

function describe(error) {
  if (error instanceof PackError) return { message: error.message, hint: error.hint };
  if (error?.name === "QuotaExceededError") return { message: "The disk is full.", hint: "Free some space and try again." };
  if (error?.name === "NotReadableError" || error?.name === "NotFoundError") {
    return { message: "The browser can no longer read the IPA.", hint: "It may have been moved or changed. Select it again." };
  }
  return { message: error?.message || String(error), hint: "" };
}

self.onmessage = async ({ data }) => {
  const { type, id } = data;
  try {
    if (type === "inspect") {
      current = null;
      const plan = await inspectIpa(data.file);
      current = { file: data.file, plan };
      self.postMessage({ type: "inspected", id, summary: plan.summary });
    } else if (type === "build") {
      self.postMessage({ type: "built", id, ...(await build(data.handle, id)) });
    }
  } catch (error) {
    self.postMessage({ type: "error", id, ...describe(error) });
  }
};

self.postMessage({ type: "ready" });
