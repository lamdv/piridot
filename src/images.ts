import type { ImageContent } from "./transport/types";

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export interface ComposerImage extends ImageContent {
	id: string;
	name: string;
	size: number;
}

const MIME_BY_EXTENSION: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	bmp: "image/bmp",
	avif: "image/avif",
};

interface FileLike {
	type?: string;
	name?: string;
}

export function imageMimeType(file: FileLike): string | undefined {
	const type = (file.type ?? "").toLowerCase();
	if (type.startsWith("image/")) return type;
	const match = /\.([a-z0-9]+)$/i.exec(file.name ?? "");
	if (!match) return undefined;
	return MIME_BY_EXTENSION[match[1].toLowerCase()];
}

export function isImageFile(file: FileLike): boolean {
	return imageMimeType(file) !== undefined;
}

/** Filter a FileList/File[] down to image files. */
export function collectImageFiles(files: ArrayLike<File> | null | undefined): File[] {
	const out: File[] = [];
	if (!files) return out;
	for (let i = 0; i < files.length; i++) {
		const file = files[i];
		if (file && isImageFile(file)) out.push(file);
	}
	return out;
}

/** Collect pasted image files from clipboard data (files or items). */
export function collectPastedImageFiles(data: DataTransfer | null | undefined): File[] {
	if (!data) return [];
	const files = collectImageFiles(data.files);
	if (files.length > 0) return files;
	const items = data.items;
	if (!items) return files;
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		if (item.kind === "file" && item.type.toLowerCase().startsWith("image/")) {
			const file = item.getAsFile();
			if (file) files.push(file);
		}
	}
	return files;
}

/** True when a drag carries at least one image file. */
export function dataTransferHasImages(
	dataTransfer: DataTransfer | null | undefined,
): boolean {
	if (!dataTransfer) return false;
	const items = dataTransfer.items;
	if (items && items.length > 0) {
		for (let i = 0; i < items.length; i++) {
			const item = items[i];
			if (item.kind === "file" && item.type.toLowerCase().startsWith("image/")) {
				return true;
			}
		}
		return false;
	}
	return Array.from(dataTransfer.types ?? []).includes("Files");
}

export function toImageContent(image: ComposerImage): ImageContent {
	return { type: "image", data: image.data, mimeType: image.mimeType };
}

export async function readImageFile(
	file: File,
	maxBytes = MAX_IMAGE_BYTES,
): Promise<ComposerImage> {
	const mimeType = imageMimeType(file);
	if (!mimeType) {
		throw new Error(`Not an image: ${file.name || "dropped file"}`);
	}
	if (file.size > maxBytes) {
		throw new Error(
			`${file.name || "Image"} is too large (${formatBytes(file.size)} > ${formatBytes(maxBytes)})`,
		);
	}
	const buffer = Buffer.from(await file.arrayBuffer());
	return {
		id: `img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		type: "image",
		data: buffer.toString("base64"),
		mimeType,
		name: file.name || `pasted-image.${mimeType.slice("image/".length)}`,
		size: file.size,
	};
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
