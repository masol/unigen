const stringRecordSchema = {
    type: 'object',
    additionalProperties: {
        type: 'string',
    },
} as const;

const stdioTransportSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['type', 'command'],
    properties: {
        type: {
            type: 'string',
            enum: ['stdio'],
        },
        command: {
            type: 'string',
            minLength: 1,
        },
        args: {
            type: 'array',
            items: {
                type: 'string',
            },
        },
        env: stringRecordSchema,
        cwd: {
            type: 'string',
        },
    },
} as const;

const sseTransportSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['type', 'url'],
    properties: {
        type: {
            type: 'string',
            enum: ['sse'],
        },
        url: {
            type: 'string',
            minLength: 1,
        },
        headers: stringRecordSchema,
        /** 前置应用：连接前必须启动的本机进程命令。 */
        prerequisiteCommand: {
            type: 'string',
            minLength: 1,
        },
        /** OAuth 2.0 issuer URL（尚未支持，仅存储）。 */
        issuerUrl: {
            type: 'string',
            minLength: 1,
            format: 'uri',
        },
    },
} as const;

const httpTransportSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['type', 'url'],
    properties: {
        type: {
            type: 'string',
            enum: ['http'],
        },
        url: {
            type: 'string',
            minLength: 1,
        },
        headers: stringRecordSchema,
        /** 前置应用：连接前必须启动的本机进程命令。 */
        prerequisiteCommand: {
            type: 'string',
            minLength: 1,
        },
        /** OAuth 2.0 issuer URL（尚未支持，仅存储）。 */
        issuerUrl: {
            type: 'string',
            minLength: 1,
            format: 'uri',
        },
    },
} as const;

export const mcpServerSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'transport'],
    properties: {
        id: {
            type: 'string',
            minLength: 1,
        },
        name: {
            type: 'string',
        },
        enabled: {
            type: 'boolean',
        },
        transport: {
            oneOf: [
                stdioTransportSchema,
                sseTransportSchema,
                httpTransportSchema,
            ],
        },
    },
} as const;