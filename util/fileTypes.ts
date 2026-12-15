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

export { supportedFileTypes, EXTENSION_ALIASES, getFileExtension, isValidFile, isVideoType };
