export declare function withDeadline<T>(operation: () => PromiseLike<T> | T, timeoutMs?: number, message?: string, onTimeout?: () => void): Promise<T>;
export declare function fetchWithDeadline(input: RequestInfo | URL, options?: RequestInit, timeoutMs?: number): Promise<Response>;
