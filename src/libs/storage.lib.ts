import path from "path";
import { Readable } from "stream";
import sharp from "sharp";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
} from "@aws-sdk/client-s3";
import config from "../config/index.js";

const CACHE_CONTROL_IMMUTABLE = "public, max-age=31536000, immutable";
const MINIO_BUCKET = "bihar-crm";
const MINIO_REGION = "ap-south-1";

interface MinioNode {
  endpoint: string;
  client: S3Client;
}

export interface StorageFileStream {
  stream: Readable;
  contentType: string;
  contentLength?: number;
  contentRange?: string;
  acceptRanges?: string;
  etag?: string;
  lastModified?: Date;
  statusCode: number;
}

function isNotFoundError(err: any): boolean {
  const status = err?.$metadata?.httpStatusCode;
  const code = err?.name || err?.Code || err?.code;
  return (
    status === 404 ||
    code === "NoSuchKey" ||
    code === "NotFound" ||
    code === "NoSuchBucket"
  );
}

function normalizeStorageKey(key: string): string {
  const forward = key.replace(/\\/g, "/");
  return path.posix
    .normalize(forward)
    .replace(/^(\.\.\/)+/, "")
    .replace(/^\/+/, "");
}

export class StorageService {
  private static nodes: MinioNode[] = [];
  private static nextNodeIndex = 0;
  private static bucketVerified = false;
  private static bucketInitPromise: Promise<void> | null = null;
  private static initialized = false;

  static isConfigured(): boolean {
    return (
      config.minio.endpoints.length > 0 &&
      Boolean(config.minio.accessKey) &&
      Boolean(config.minio.secretKey)
    );
  }

  static getStorageStatus(): {
    driver: "minio";
    configured: boolean;
    bucket: string;
    endpoints: string[];
  } {
    return {
      driver: "minio",
      configured: this.isConfigured(),
      bucket: MINIO_BUCKET,
      endpoints: config.minio.endpoints,
    };
  }

  private static initClients(): void {
    if (this.nodes.length > 0) return;

    if (!this.isConfigured()) {
      throw new Error(
        "MinIO storage is not configured (MINIO_ENDPOINTS, MINIO_ACCESS_KEY, MINIO_SECRET_KEY required)",
      );
    }

    this.nodes = config.minio.endpoints.map((endpoint) => ({
      endpoint,
      client: new S3Client({
        endpoint,
        region: MINIO_REGION,
        credentials: {
          accessKeyId: config.minio.accessKey,
          secretAccessKey: config.minio.secretKey,
        },
        forcePathStyle: true,
        maxAttempts: 2,
      }),
    }));
  }

  /**
   * Initializes MinIO clients and ensures the target bucket exists.
   */
  static async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    if (!this.isConfigured()) {
      console.error(
        "[StorageService] MinIO is not configured. Set MINIO_ENDPOINTS, MINIO_ACCESS_KEY, and MINIO_SECRET_KEY.",
      );
      return;
    }

    this.initClients();
    try {
      await this.ensureBucketExists();
      console.log(
        `[StorageService] MinIO initialized (bucket: "${MINIO_BUCKET}", endpoints: ${config.minio.endpoints.join(", ")})`,
      );
    } catch (error) {
      console.error(
        "[StorageService] MinIO bucket initialization deferred (will retry on demand):",
        error,
      );
    }
  }

  private static async ensureBucketExists(): Promise<void> {
    if (this.bucketVerified) return;
    if (this.bucketInitPromise) return this.bucketInitPromise;

    this.bucketInitPromise = (async () => {
      await this.executeWithFailover(async (client) => {
        try {
          await client.send(
            new HeadBucketCommand({ Bucket: MINIO_BUCKET }),
          );
        } catch (err: any) {
          if (isNotFoundError(err)) {
            await client.send(
              new CreateBucketCommand({ Bucket: MINIO_BUCKET }),
            );
            console.log(
              `[StorageService] Created MinIO bucket "${MINIO_BUCKET}"`,
            );
          } else {
            throw err;
          }
        }
      });
      this.bucketVerified = true;
    })().finally(() => {
      this.bucketInitPromise = null;
    });

    return this.bucketInitPromise;
  }

  /**
   * Executes an S3 operation using round-robin load distribution and
   * automatic failover across all configured MinIO endpoints.
   */
  private static async executeWithFailover<T>(
    operation: (client: S3Client, endpoint: string) => Promise<T>,
    options: { retryOnNotFound?: boolean } = {},
  ): Promise<T> {
    this.initClients();

    const startIndex = this.nextNodeIndex % this.nodes.length;
    this.nextNodeIndex = (startIndex + 1) % this.nodes.length;

    let lastError: unknown;
    for (let offset = 0; offset < this.nodes.length; offset++) {
      const node = this.nodes[(startIndex + offset) % this.nodes.length];
      try {
        return await operation(node.client, node.endpoint);
      } catch (err: any) {
        lastError = err;
        if (isNotFoundError(err) && !options.retryOnNotFound) {
          throw err;
        }
        const hasMoreNodes = offset < this.nodes.length - 1;
        if (hasMoreNodes) {
          console.warn(
            `[StorageService] MinIO node ${node.endpoint} failed (${err?.message || err}), failing over to next node`,
          );
        }
      }
    }

    throw lastError;
  }

  /**
   * Uploads or updates a file in MinIO.
   *
   * @param key The S3 object key (e.g., "grievances/123/file.jpg")
   * @param fileBuffer Raw file buffer from multer
   * @param mimetype MIME type of the uploaded file
   * @returns Public URL path ("/uploads/<key>")
   */
  static async uploadFile(
    key: string,
    fileBuffer: Buffer,
    mimetype: string,
  ): Promise<string> {
    const normalizedKey = normalizeStorageKey(key);
    let finalBuffer = fileBuffer;
    let finalContentType = mimetype || "application/octet-stream";

    // Apply high-quality WebP compression to images
    if (finalContentType.startsWith("image/")) {
      try {
        finalBuffer = await sharp(fileBuffer)
          .webp({ quality: 90, nearLossless: true })
          .toBuffer();
        finalContentType = "image/webp";
      } catch (error) {
        console.warn(
          "[StorageService] Image compression failed, uploading original file...",
          error,
        );
      }
    }

    await this.ensureBucketExists();
    await this.executeWithFailover(async (client) => {
      await client.send(
        new PutObjectCommand({
          Bucket: MINIO_BUCKET,
          Key: normalizedKey,
          Body: finalBuffer,
          ContentType: finalContentType,
          CacheControl: CACHE_CONTROL_IMMUTABLE,
        }),
      );
    });

    return `/uploads/${normalizedKey}`;
  }

  /**
   * Streams a file from MinIO for HTTP delivery, supporting HTTP Range requests.
   * Returns null if the object does not exist.
   */
  static async getFileStream(
    key: string,
    range?: string,
  ): Promise<StorageFileStream | null> {
    const normalizedKey = normalizeStorageKey(key);
    if (!normalizedKey) {
      return null;
    }

    try {
      const response = await this.executeWithFailover(
        async (client) =>
          client.send(
            new GetObjectCommand({
              Bucket: MINIO_BUCKET,
              Key: normalizedKey,
              ...(range ? { Range: range } : {}),
            }),
          ),
        { retryOnNotFound: true },
      );

      if (!response.Body) {
        return null;
      }

      const stream =
        response.Body instanceof Readable
          ? response.Body
          : Readable.fromWeb(response.Body as any);

      return {
        stream,
        contentType: response.ContentType || "application/octet-stream",
        contentLength: response.ContentLength,
        contentRange: response.ContentRange,
        acceptRanges: response.AcceptRanges || "bytes",
        etag: response.ETag,
        lastModified: response.LastModified,
        statusCode: response.ContentRange ? 206 : 200,
      };
    } catch (err: any) {
      if (isNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Deletes a specific file from MinIO by its key.
   */
  static async deleteFile(key: string): Promise<void> {
    const normalizedKey = normalizeStorageKey(key);
    if (!normalizedKey) return;

    await this.executeWithFailover(async (client) => {
      await client.send(
        new DeleteObjectCommand({
          Bucket: MINIO_BUCKET,
          Key: normalizedKey,
        }),
      );
    });
  }
}

StorageService.init();
