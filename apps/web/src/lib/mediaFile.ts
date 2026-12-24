/** What POST /media/upload accepts; checked here first so people hear about it before uploading. */
export const MAX_MEDIA_BYTES = 100 * 1024 * 1024;

const VIDEO_NAME = /\.(mp4|mov|avi|webm)$/i;
const IMAGE_NAME = /\.(jpe?g|png|gif)$/i;

export function isVideoFile(file: File): boolean {
  return VIDEO_NAME.test(file.name);
}

/** The reason a file cannot be attached, or null when it can. */
export function mediaFileProblem(file: File): string | null {
  if (!VIDEO_NAME.test(file.name) && !IMAGE_NAME.test(file.name)) {
    return `Chưa hỗ trợ tệp "${file.name}". Hãy dùng PNG, JPG, GIF, MP4, MOV, AVI hoặc WEBM.`;
  }
  if (file.size === 0) return `Tệp "${file.name}" trống.`;
  if (file.size > MAX_MEDIA_BYTES) return `Tệp "${file.name}" vượt quá 100MB.`;
  return null;
}
