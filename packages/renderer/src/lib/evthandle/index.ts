import { setupClarify } from "./clarify";
import { setupDiagnostics } from "./diagnostics";
import { setupToaster } from "./toaster";


export async function setup() {
    setupDiagnostics();
    setupClarify();
    setupToaster();
}