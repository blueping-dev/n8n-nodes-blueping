import type { INodeProperties } from 'n8n-workflow';

const forInboxes = (operation: string[]) => ({ show: { resource: ['inbox'], operation } });
const forMessages = (operation: string[]) => ({ show: { resource: ['message'], operation } });

// One picker for every place that names an inbox: one from the list, or its ID or address.
const inboxLocator = (operations: string[]): INodeProperties => ({
	displayName: 'Inbox',
	name: 'inboxId',
	type: 'resourceLocator',
	default: { mode: 'list', value: '' },
	required: true,
	description: 'The inbox to use',
	displayOptions: forMessages(operations),
	modes: [
		{
			displayName: 'From List',
			name: 'list',
			type: 'list',
			placeholder: 'Select an inbox...',
			typeOptions: {
				searchListMethod: 'searchInboxes',
				searchable: true,
			},
		},
		{
			displayName: 'By ID or Address',
			name: 'id',
			type: 'string',
			placeholder: 'e.g. inb_4Rt8Kq2Wx6Lm9Pz1',
			hint: 'An inbox ID (inb_...) or its address (username@blueping.dev)',
		},
	],
});

const messageIdField = (operations: string[], description: string): INodeProperties => ({
	displayName: 'Message ID',
	name: 'messageId',
	type: 'string',
	required: true,
	default: '',
	placeholder: 'e.g. em_9PzR4fYc1KwM6tDq3VxB',
	description,
	displayOptions: forMessages(operations),
});

const simplifyField = (operations: string[]): INodeProperties => ({
	displayName: 'Simplify',
	name: 'simplify',
	type: 'boolean',
	default: true,
	description: 'Whether to return a simplified version of the response instead of the raw data',
	displayOptions: forMessages(operations),
});

// What a send and a reply share in their options: the HTML, files, retries and limits.
const attachmentsOption: INodeProperties = {
	displayName: 'Attachments',
	name: 'attachments',
	type: 'string',
	default: '',
	placeholder: 'e.g. data, invoice',
	description:
		'Names of the input binary fields to attach, separated by commas. Up to 10 MB of files in all.',
};
const htmlOption: INodeProperties = {
	displayName: 'HTML',
	name: 'html',
	type: 'string',
	default: '',
	typeOptions: { rows: 5 },
	description: "The HTML version of the email. Keep 'Text' too, for readers that show plain text.",
};
const idempotencyOption: INodeProperties = {
	displayName: 'Idempotency Key',
	name: 'idempotencyKey',
	type: 'string',
	default: '',
	description:
		'A value unique to this email. The same key again returns the first answer instead of sending twice. Left empty, the node makes one that stays the same when n8n retries the item.',
};
const ifLimitedOption: INodeProperties = {
	displayName: 'When a Limit Is Met',
	name: 'ifLimited',
	type: 'options',
	default: 'queue',
	description:
		"What happens when the email meets a limit that passes with time, such as the plan's sends for the day",
	options: [
		{
			name: 'Queue It',
			value: 'queue',
			description: 'Blueping accepts it with status queued and sends it by itself at sends_at',
		},
		{
			name: 'Refuse It',
			value: 'refuse',
			description: 'The node fails with the limit, and nothing is sent',
		},
	],
};

export const resourceProperty: INodeProperties = {
	displayName: 'Resource',
	name: 'resource',
	type: 'options',
	noDataExpression: true,
	options: [
		{ name: 'Inbox', value: 'inbox' },
		{ name: 'Message', value: 'message' },
	],
	default: 'message',
};

export const inboxProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['inbox'] } },
		options: [
			{
				name: 'Create',
				value: 'create',
				description: 'Create a new inbox with its own address, ready to receive at once',
				action: 'Create inbox',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				description: 'Retrieve a list of inboxes',
				action: 'Get many inboxes',
			},
		],
		default: 'create',
	},
	{
		displayName: 'Username',
		name: 'username',
		type: 'string',
		default: '',
		placeholder: 'e.g. acme-support',
		description:
			'The part before the @: 3 to 40 lowercase letters, digits, dots, hyphens and underscores. Leave it empty for a generated one. Asking again for a username this agent already has returns that inbox.',
		displayOptions: forInboxes(['create']),
	},
	{
		displayName: 'Additional Fields',
		name: 'additionalFields',
		type: 'collection',
		placeholder: 'Add Field',
		default: {},
		displayOptions: forInboxes(['create']),
		options: [
			{
				displayName: 'Client ID',
				name: 'clientId',
				type: 'string',
				default: '',
				description:
					'Your own ID for this inbox, up to 100 characters. Creating again with the same client ID returns the same inbox.',
			},
			{
				displayName: 'Display Name',
				name: 'displayName',
				type: 'string',
				default: '',
				placeholder: 'e.g. Acme Support',
				description: 'The name people see next to the address, up to 80 characters',
			},
		],
	},
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: forInboxes(['getAll']),
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		default: 50,
		typeOptions: { minValue: 1 },
		description: 'Max number of results to return',
		displayOptions: { show: { resource: ['inbox'], operation: ['getAll'], returnAll: [false] } },
	},
	{
		displayName: 'Filters',
		name: 'filters',
		type: 'collection',
		placeholder: 'Add Filter',
		default: {},
		displayOptions: forInboxes(['getAll']),
		options: [
			{
				displayName: 'Search',
				name: 'search',
				type: 'string',
				default: '',
				placeholder: 'e.g. support',
				description: 'The inboxes whose address or display name contains this text',
			},
		],
	},
];

export const messageProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['message'] } },
		options: [
			{
				name: 'Get',
				value: 'get',
				description: 'Read one email whole: its text, HTML, links and verdicts',
				action: 'Get message',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				description: 'Retrieve a list of emails of an inbox, newest first',
				action: 'Get many messages',
			},
			{
				name: 'Reply',
				value: 'reply',
				description: 'Answer an email in its thread',
				action: 'Reply to message',
			},
			{
				name: 'Send',
				value: 'send',
				description: 'Send a new email from an inbox',
				action: 'Send message',
			},
			{
				name: 'Wait for Code',
				value: 'waitForCode',
				description: 'Wait for the verification code or sign-in link of the next email',
				action: 'Wait for verification code',
			},
		],
		default: 'send',
	},
	inboxLocator(['send', 'getAll', 'waitForCode']),

	// Send
	{
		displayName: 'To',
		name: 'to',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. ana@example.com',
		description:
			'One address or several, separated by commas. An address can carry a name: Ana Ruiz &lt;ana@example.com&gt;.',
		displayOptions: forMessages(['send']),
	},
	{
		displayName: 'Subject',
		name: 'subject',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. Your invoice for November',
		displayOptions: forMessages(['send']),
	},
	{
		displayName: 'Text',
		name: 'text',
		type: 'string',
		default: '',
		typeOptions: { rows: 5 },
		description: "The plain text of the email. Fill in 'Text', 'HTML' in the options, or both.",
		displayOptions: forMessages(['send', 'reply']),
	},
	{
		displayName: 'Options',
		name: 'sendOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: forMessages(['send']),
		options: [
			attachmentsOption,
			{
				displayName: 'BCC',
				name: 'bcc',
				type: 'string',
				default: '',
				placeholder: 'e.g. records@example.com',
				description: 'Addresses that get a copy no one else sees, separated by commas',
			},
			{
				displayName: 'CC',
				name: 'cc',
				type: 'string',
				default: '',
				placeholder: 'e.g. bob@example.com',
				description: 'Addresses that get a copy, separated by commas',
			},
			htmlOption,
			idempotencyOption,
			ifLimitedOption,
		],
	},

	// Reply, Get
	messageIdField(['reply'], 'The email to answer. The reply goes to its sender, in the same thread.'),
	messageIdField(['get'], 'The email to read, such as the ID the Blueping Trigger gives'),
	{
		displayName: 'Options',
		name: 'replyOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: forMessages(['reply']),
		options: [
			attachmentsOption,
			htmlOption,
			idempotencyOption,
			{
				displayName: 'Reply All',
				name: 'replyAll',
				type: 'boolean',
				default: false,
				description: 'Whether to also answer everyone in To and Cc of the email, besides this inbox',
			},
			ifLimitedOption,
		],
	},
	simplifyField(['get', 'getAll']),

	// Get Many
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: forMessages(['getAll']),
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		default: 50,
		typeOptions: { minValue: 1 },
		description: 'Max number of results to return',
		displayOptions: { show: { resource: ['message'], operation: ['getAll'], returnAll: [false] } },
	},
	{
		displayName: 'Filters',
		name: 'filters',
		type: 'collection',
		placeholder: 'Add Filter',
		default: {},
		displayOptions: forMessages(['getAll']),
		options: [
			{
				displayName: 'Include Held Email',
				name: 'includeHeld',
				type: 'boolean',
				default: false,
				description:
					'Whether to also list email Blueping held because its sender failed authentication or it carries text aimed at an AI model',
			},
			{
				displayName: 'Search',
				name: 'search',
				type: 'string',
				default: '',
				placeholder: 'e.g. invoice',
				description: 'Words to find in the subject, the sender and the text. Every word must match.',
			},
			{
				displayName: 'Since',
				name: 'since',
				type: 'string',
				default: '',
				placeholder: 'e.g. em_9PzR4fYc1KwM6tDq3VxB',
				description: 'Email that arrived after this message ID or date, oldest first',
			},
			{
				displayName: 'Thread ID',
				name: 'threadId',
				type: 'string',
				default: '',
				placeholder: 'e.g. th_3HkT9cVb2LwQ8sXe5RmN',
				description: 'The email of this conversation',
			},
		],
	},

	// Wait for Code
	{
		displayName: 'Wait Up To (Seconds)',
		name: 'waitSeconds',
		type: 'number',
		default: 60,
		typeOptions: { minValue: 0, maxValue: 300 },
		description:
			'How long to wait when no code is there yet. A code that arrived in the 10 minutes before this step counts too.',
		displayOptions: forMessages(['waitForCode']),
	},
	{
		displayName: 'Options',
		name: 'codeOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: forMessages(['waitForCode']),
		options: [
			{
				displayName: 'From',
				name: 'from',
				type: 'string',
				default: '',
				placeholder: 'e.g. github.com',
				description: 'A code from this address or domain',
			},
			{
				displayName: 'Since',
				name: 'since',
				type: 'string',
				default: '',
				placeholder: 'e.g. 2026-11-22T10:00:00Z',
				description:
					'A code that arrived after this message ID or date. By default, the 10 minutes before this step.',
			},
		],
	},
];
