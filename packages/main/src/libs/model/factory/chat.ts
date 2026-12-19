import type { Provider } from '$types/index.js';
import type { LanguageModelV4 } from '@ai-sdk/provider';
import { createProvider } from './provider.js';


//provider: $local： 以$开头的Provider为内建Provider.
export function createModel(provider: Provider, modelId: string): LanguageModelV4 {
    const pvInst = createProvider(provider);
    const model = pvInst.languageModel(modelId);
    // try {
    //     // @ts-expect-error 重置内部Provider.
    //     model.real_provider = provider.id;
    // } catch (e) {
    //     Logger.error(getErrorMessage(e))
    // }
    return model;
}
