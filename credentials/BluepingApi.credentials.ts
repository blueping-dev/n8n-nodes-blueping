import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class BluepingApi implements ICredentialType {
	name = 'bluepingApi';

	displayName = 'Blueping API';

	icon: Icon = { light: 'file:../icons/blueping.svg', dark: 'file:../icons/blueping.dark.svg' };

	documentationUrl = 'https://blueping.dev/docs/api';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description:
				'A key from your Blueping dashboard (bp_live_...), or the api_key that POST /v1/signup returns to an agent',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://blueping.dev',
			description:
				'The Blueping address to call. Keep the default unless you run your own deployment.',
		},
	];

	// Every request carries the key as a bearer token, the only scheme the Blueping API takes.
	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	// GET /v1/me/limits answers 200 for any working key, with the plan and what it allows.
	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl}}',
			url: '/v1/me/limits',
			method: 'GET',
		},
	};
}
