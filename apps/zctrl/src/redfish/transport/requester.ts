export interface RedfishHttpResponse {
  status: number;
  text: string;
  headers: Record<string, string>;
}

export interface RedfishRequestParams {
  url: string;
  method: string;
  headers: Record<string, string>;
  username: string;
  password: string;
  body: string | null;
  timeoutS: number;
}

export type RedfishRequester = (params: RedfishRequestParams) => Promise<RedfishHttpResponse>;
