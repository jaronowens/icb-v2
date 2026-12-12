import { open } from 'node:fs/promises';
import { imageSize } from 'image-size';

/*
 * Checks that a file is what its extension says before it's hashed and given rows (specs/cleanup). Only the start of
 * the file is read: images by their header (which also gives their dimensions), videos by their magic bytes. A file
 * whose header is fine but whose body is corrupt passes; the perceptual hash job marks it unhashable later.
 */

type FileCheck =
    /* width and height are the displayed size for images, null for videos */
    | { status: 'valid', width: number | null, height: number | null }
    /* the file was read, but isn't what its extension says */
    | { status: 'invalid', reason: string }
    /* the file couldn't be opened or read (permissions, in use, gone); worth trying again later */
    | { status: 'unreadable', reason: string };

/* File types image-size reads. */
const IMAGE_TYPES: string[] = ['jpg', 'jpeg', 'png', 'webp', 'gif'];
/* Same limit image-size's own imageSizeFromFile uses: headers are near the start of the file.
   (image-size/fromFile isn't used because it doesn't resolve under this project's moduleResolution.) */
const MAX_HEADER_BYTES: number = 512 * 1024;
/* EXIF orientations 5-8 rotate the image 90 or 270 degrees, so the displayed width and height are swapped. */
const ROTATED_ORIENTATIONS: number[] = [5, 6, 7, 8];

/* A video's signature: `bytes` at `offset`. mp4 has an 'ftyp' box first; webm starts with the EBML header. */
const VIDEO_SIGNATURES: Record<string, { offset: number, bytes: number[] }> = {
    mp4: { offset: 4, bytes: [0x66, 0x74, 0x79, 0x70] },
    webm: { offset: 0, bytes: [0x1a, 0x45, 0xdf, 0xa3] },
};

/* Reads up to `length` bytes from the start of the file. */
const readStart = async (filePath: string, length: number): Promise<Uint8Array> => {
    const handle = await open(filePath, 'r');
    try {
        const { size } = await handle.stat();
        const buffer = new Uint8Array(Math.min(size, length));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return buffer.subarray(0, bytesRead);
    } finally {
        await handle.close();
    }
}

const checkImage = (buffer: Uint8Array, extension: string): FileCheck => {
    let result;
    try {
        result = imageSize(buffer);
    } catch (err) {
        return { status: 'invalid', reason: `not a readable ${extension} image: ${err.message}` };
    }
    const { width, height, orientation } = result;
    if (!width || !height) {
        return { status: 'invalid', reason: `not a readable ${extension} image: no dimensions in its header` };
    }
    return ROTATED_ORIENTATIONS.includes(orientation)
        ? { status: 'valid', width: height, height: width }
        : { status: 'valid', width, height };
}

const checkVideo = (buffer: Uint8Array, extension: string): FileCheck => {
    const { offset, bytes } = VIDEO_SIGNATURES[extension];
    const matches = buffer.length >= offset + bytes.length && bytes.every((byte, i) => buffer[offset + i] === byte);
    return matches
        ? { status: 'valid', width: null, height: null }
        : { status: 'invalid', reason: `not a ${extension} video: its signature is missing` };
}

/**
 * Whether the file at `filePath` is a valid file of `extension` (lowercase, one of the supported types), with its
 * dimensions if it's an image. Never throws.
 */
const inspectFile = async (filePath: string, extension: string): Promise<FileCheck> => {
    const isImage = IMAGE_TYPES.includes(extension);
    if (!isImage && !(extension in VIDEO_SIGNATURES)) {
        return { status: 'invalid', reason: `unsupported file type: .${extension}` };
    }
    let buffer: Uint8Array;
    try {
        buffer = await readStart(filePath, isImage ? MAX_HEADER_BYTES : 16);
    } catch (err) {
        return { status: 'unreadable', reason: err.message };
    }
    return isImage ? checkImage(buffer, extension) : checkVideo(buffer, extension);
}

export { inspectFile, FileCheck };
