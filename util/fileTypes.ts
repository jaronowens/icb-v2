/* The file types mimi-api serves, shared by sync, POST /media and the GET /media extension filter. */

const supportedFileTypes: string[] = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'mp4', 'webm'];

/* Extensions that are the same file type spelled differently. A search for one matches all of them. */
const EXTENSION_ALIASES: string[][] = [['jpg', 'jpeg']];

const VIDEO_TYPES: string[] = ['mp4', 'webm'];

/* A file name's extension, in lowercase: photo.JPG is a jpg. */
const getFileExtension = (fileName: string): string => {
    const extension = fileName.split('.').pop();
    if (extension) {
        return extension.split(/\#|\?/)[0].toLowerCase();
    }
    return '';
}

const isValidFile = (fileName: string): boolean => supportedFileTypes.includes(getFileExtension(fileName));

const isVideoType = (extension: string): boolean => VIDEO_TYPES.includes(extension);

/* Hydrus's mime types for the supported file types (specs/18-hydrus-loaned-media). Any other Hydrus file is unsupported. */
const HYDRUS_MIME_TYPES: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
};

/*
 * A Hydrus search term that keeps only the supported file types. Hydrus names animated gifs separately from still ones;
 * both have the mime type image/gif.
 */
const HYDRUS_FILETYPE_TERM: string = 'system:filetype = jpeg, png, webp, gif, animated gif, mp4, webm';

export { HYDRUS_MIME_TYPES, HYDRUS_FILETYPE_TERM, supportedFileTypes, EXTENSION_ALIASES, getFileExtension, isValidFile, isVideoType };
