import JSZip from "jszip";

export async function readXmlFile(file) {
  if (/\.mxl$/i.test(file.name)) {
    const zip = await JSZip.loadAsync(file);
    let path = null;
    const container = zip.file("META-INF/container.xml");

    if (container) {
      const text = await container.async("text");
      const doc = new DOMParser().parseFromString(text, "application/xml");
      path = doc.querySelector("rootfile")?.getAttribute("full-path");
    }

    path = path || Object.keys(zip.files).find((x) => /\.(xml|musicxml)$/i.test(x) && !x.includes("container.xml"));
    if (!path || !zip.file(path)) throw new Error("Không tìm thấy XML chính trong file MXL");
    return await zip.file(path).async("text");
  }

  return await file.text();
}
