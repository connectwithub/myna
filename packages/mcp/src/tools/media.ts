import * as z from 'zod';
import { defineTool } from '../registry.js';

const pending = async (): Promise<never> => {
  throw new Error('not implemented yet');
};

/** `upload_media`: upload a file under the root, or inline base64 bytes. */
export const uploadMediaTool = defineTool({
  name: 'upload_media',
  toolset: 'media',
  title: 'Upload media',
  description:
    'Upload media to this number from a file under the server root or from base64 bytes, and get a media id to send.',
  input: z.object({}),
  output: z.object({}),
  hints: 'write',
  sends: false,
  run: pending,
});

/** `get_media`: an uploaded media item's type, size and hash. */
export const getMediaTool = defineTool({
  name: 'get_media',
  toolset: 'media',
  title: 'Get media details',
  description: 'Read the MIME type, size and SHA-256 of media on this number.',
  input: z.object({}),
  output: z.object({}),
  hints: 'read',
  sends: false,
  run: pending,
});

/** `download_media`: fetch media bytes, inline or into a new file under the root. */
export const downloadMediaTool = defineTool({
  name: 'download_media',
  toolset: 'media',
  title: 'Download media',
  description:
    'Download media: small images and audio inline, anything else into a new file under the server root.',
  input: z.object({}),
  output: z.object({}),
  hints: 'write-idempotent',
  sends: false,
  run: pending,
});

/** `delete_media`: delete media from this number. */
export const deleteMediaTool = defineTool({
  name: 'delete_media',
  toolset: 'media',
  title: 'Delete media',
  description: 'Delete media from this number. Its id stops working.',
  input: z.object({}),
  output: z.object({}),
  hints: 'destroy',
  sends: false,
  run: pending,
});

/** The tools of the `media` toolset, in `TOOL_NAMES` order. */
export const mediaTools = [
  uploadMediaTool,
  getMediaTool,
  downloadMediaTool,
  deleteMediaTool,
] as const;
