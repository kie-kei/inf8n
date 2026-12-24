// The API returns raw bytes, not a trustworthy media type or extension.
async function format(blob: Blob) {
  const magic = String.fromCharCode(...new Uint8Array(await blob.slice(0,12).arrayBuffer()));
  if (/^%PDF-\d\.\d/.test(magic)) return "application/pdf";
  if (magic.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (magic.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (/^GIF8[79]a/.test(magic)) return "image/gif";
  if (magic.startsWith("RIFF") && magic.slice(8,12) === "WEBP") return "image/webp";
  return "application/octet-stream";
}

function link(path: string, url: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = path.split("/").pop()!;
  a.textContent = "Скачать";
  return a;
}

export function download(path: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  link(path,url).click();
  setTimeout(()=>URL.revokeObjectURL(url),0);
}

export async function viewer(parent: HTMLElement, path: string, blob: Blob, versionLabel: string) {
  const mime = await format(blob);
  const url = URL.createObjectURL(blob.slice(0,blob.size,mime));
  const a = link(path,url);
  parent.className = "viewer";
  parent.append(a);
  if (mime === "application/pdf") {
    const frame = document.createElement("iframe");
    frame.title = path;
    frame.src = url;
    parent.append(frame);
  } else if (mime.startsWith("image/")) {
    const img = document.createElement("img");
    img.alt = path;
    img.src = url;
    parent.append(img);
  } else {
    const info = document.createElement("p");
    info.textContent = a.download + " · " + path + " · " + blob.size + " байт · " + versionLabel;
    parent.append(info);
  }
  return () => URL.revokeObjectURL(url);
}
