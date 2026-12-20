import pTimeout from 'p-timeout';

export async function delay(ms: number, signal?: AbortSignal): Promise<void> {
    // 创建一个永远不会 resolve 的 Promise（或者一个在很久以后才 resolve 的 Promise，但 pTimeout 会处理超时）
    // 实际上，pTimeout 需要一个 input promise。我们可以使用一个永不 resolve 的 Promise。
    const neverResolve = new Promise<void>(() => { });

    await pTimeout(neverResolve, {
        milliseconds: ms,
        signal,
        fallback: () => { }, // 超时时解析为 undefined
    });
};


export class TrackableDeferred<T> {
    public readonly promise: Promise<T>;
    public readonly resolve: (value: T | PromiseLike<T>) => void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    public readonly reject: (reason?: any) => void;

    private _isFulfilled = false;
    private _isRejected = false;

    constructor() {
        const { promise, resolve, reject } = Promise.withResolvers<T>();

        this.resolve = (value) => {
            if (this.isSettled) return;
            this._isFulfilled = true;
            resolve(value);
        };

        this.reject = (reason) => {
            if (this.isSettled) return;
            this._isRejected = true;
            reject(reason);
        };

        this.promise = promise;
    }

    public get isFulfilled() { return this._isFulfilled; }
    public get isRejected() { return this._isRejected; }
    public get isSettled() { return this._isFulfilled || this._isRejected; }
    public get isPending() { return !this.isSettled; }
}
