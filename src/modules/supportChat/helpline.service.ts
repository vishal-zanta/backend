import axios, { AxiosError, AxiosInstance } from "axios";
import type {
  IChatCitation,
  IChatContact,
  HelplineDeclineReason,
  HelplineLang,
  HelplineReplyStatus,
} from "./supportChat.model.js";

export interface HelplineWelcomeResponse {
  greeting: string;
  options: string[];
}

export interface HelplineHistoryTurn {
  q: string;
  a: string;
}

export interface HelplineSendMessageRequest {
  message: string;
  history: HelplineHistoryTurn[];
}

export interface HelplineSendMessageResponse {
  status: HelplineReplyStatus;
  answer: string;
  citations: IChatCitation[];
  contacts: IChatContact[];
  options: string[];
  question?: string;
  reason?: HelplineDeclineReason;
  lang: HelplineLang;
  queryId: string;
  asof: string;
  ms: number;
}

export interface HelplineRateRequest {
  queryId: string;
  helpful: boolean;
}

export interface ParsedHelplineError {
  code: number;
  retryAfter?: number;
  message: string;
  retryable: boolean;
}

const MIN_TIMEOUT_MS = 35_000;

function getClient(): AxiosInstance {
  const baseURL = (process.env.HELPLINE_BASE_URL || "").replace(/\/+$/, "");
  const apiKey = process.env.HELPLINE_API_KEY || "";

  if (!baseURL) {
    throw new Error("HELPLINE_BASE_URL environment variable is not configured");
  }
  if (!apiKey) {
    throw new Error("HELPLINE_API_KEY environment variable is not configured");
  }

  const configuredTimeout = Number(process.env.HELPLINE_TIMEOUT_MS);
  const timeout =
    Number.isFinite(configuredTimeout) && configuredTimeout >= MIN_TIMEOUT_MS
      ? configuredTimeout
      : MIN_TIMEOUT_MS;

  return axios.create({
    baseURL,
    timeout,
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
    },
  });
}

function parseRetryAfterSeconds(headerValue: unknown): number | undefined {
  if (headerValue === undefined || headerValue === null) {
    return undefined;
  }
  const raw = Array.isArray(headerValue) ? headerValue[0] : String(headerValue);
  const asNumber = Number(raw);
  if (Number.isFinite(asNumber) && asNumber > 0) {
    return Math.ceil(asNumber);
  }
  const asDate = Date.parse(raw);
  if (!Number.isNaN(asDate)) {
    const diffSeconds = Math.ceil((asDate - Date.now()) / 1000);
    return diffSeconds > 0 ? diffSeconds : 1;
  }
  return undefined;
}

/**
 * Maps Axios / upstream errors from Helpline API into structured retry metadata.
 */
export function parseHelplineError(error: unknown): ParsedHelplineError {
  if (axios.isAxiosError(error)) {
    const axiosErr = error as AxiosError<{ message?: string }>;

    if (
      axiosErr.code === "ECONNABORTED" ||
      axiosErr.code === "ETIMEDOUT" ||
      axiosErr.message.toLowerCase().includes("timeout")
    ) {
      return {
        code: 408,
        message: "Upstream helpline request timed out. Please retry.",
        retryable: true,
      };
    }

    const status = axiosErr.response?.status;
    if (status === 503) {
      const retryAfter = parseRetryAfterSeconds(
        axiosErr.response?.headers?.["retry-after"]
      );
      return {
        code: 503,
        retryAfter: retryAfter ?? 10,
        message: "Helpline service is busy. Please retry after a short wait.",
        retryable: true,
      };
    }

    if (status === 500) {
      return {
        code: 500,
        message: "Helpline service encountered an error. Please retry.",
        retryable: true,
      };
    }

    if (status === 409) {
      return {
        code: 409,
        message:
          "Sorry, the helpline knowledge base is currently unavailable. Please try again later.",
        retryable: false,
      };
    }

    if (status === 400 || status === 401 || status === 403) {
      return {
        code: status,
        message: "Unable to process your request at the moment.",
        retryable: false,
      };
    }

    if (status) {
      return {
        code: status,
        message: "Helpline service returned an unexpected error.",
        retryable: status >= 500,
      };
    }
  }

  return {
    code: 500,
    message: "Failed to reach helpline service. Please retry.",
    retryable: true,
  };
}

export const HelplineService = {
  async getWelcome(): Promise<HelplineWelcomeResponse> {
    const client = getClient();
    const { data } = await client.get<HelplineWelcomeResponse>("/chat/welcome");
    return data;
  },

  async sendMessage(
    payload: HelplineSendMessageRequest
  ): Promise<HelplineSendMessageResponse> {
    const client = getClient();
    const { data } = await client.post<HelplineSendMessageResponse>(
      "/chat/messages",
      payload
    );
    return data;
  },

  async rateReply(payload: HelplineRateRequest): Promise<void> {
    const client = getClient();
    await client.post("/chat/ratings", payload);
  },

  async getKnowledgeStatus(): Promise<unknown> {
    const client = getClient();
    const { data } = await client.get("/knowledge");
    return data;
  },

  async getKnowledgeQuestions(): Promise<unknown> {
    const client = getClient();
    const { data } = await client.get("/knowledge/questions");
    return data;
  },

  async getKnowledgeContacts(): Promise<unknown> {
    const client = getClient();
    const { data } = await client.get("/knowledge/contacts");
    return data;
  },

  async getKnowledgeDocuments(): Promise<unknown> {
    const client = getClient();
    const { data } = await client.get("/knowledge/documents");
    return data;
  },

  async uploadKnowledgeDocument(params: {
    files: Array<{
      buffer: Buffer;
      originalname: string;
      mimetype: string;
    }>;
    kind?: string;
  }): Promise<unknown> {
    const client = getClient();
    const formData = new FormData();
    for (const file of params.files) {
      const blob = new Blob([new Uint8Array(file.buffer)], {
        type: file.mimetype,
      });
      formData.append("files", blob, file.originalname);
    }
    if (params.kind) {
      formData.append("kind", params.kind);
    }

    const { data } = await client.post("/knowledge/documents", formData, {
      headers: {
        // Let axios/fetch set the multipart boundary automatically
        "Content-Type": "multipart/form-data",
      },
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    });
    return data;
  },

  async deleteKnowledgeDocument(documentId: string): Promise<unknown> {
    const client = getClient();
    const { data } = await client.delete(
      `/knowledge/documents/${encodeURIComponent(documentId)}`
    );
    return data;
  },

  async searchKnowledge(payload: {
    query: string;
    top_k: number;
  }): Promise<unknown> {
    const client = getClient();
    const { data } = await client.post("/search", payload);
    return data;
  },
};
