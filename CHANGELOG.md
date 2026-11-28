# Changelog

## 1.0.0

- Blueping node, usable as a tool by the AI Agent node:
  - Inbox: Create, Get Many.
  - Message: Send, Reply, Get, Get Many, Wait for Code.
- Blueping Trigger: starts a workflow when an email arrives, for every inbox or one. It subscribes its webhook to `email.received` on activation, removes it on deactivation, and checks the `Blueping-Signature` of each delivery.
