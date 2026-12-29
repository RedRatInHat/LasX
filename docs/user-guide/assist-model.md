# Choose a model during a meeting

With a CLI provider selected, open the model button beside the meeting actions. Choose a model from the provider's catalog and, where offered, a reasoning effort. **Refresh models** reloads the list. A higher effort can increase latency.

The selection is for the next **Assist** request, including the keyboard shortcut and Auto-Answer. It does not interrupt an answer in progress. Other actions and the saved Fast and Deep settings are unchanged. Choose **Default** to use the configured Fast model again. Ending the meeting or switching providers clears the selection.

A changed model, unsupported reasoning effort or unavailable provider stops a pinned request. Refresh the list and select a current entry or reset to the default. Provider plan limits and pricing still apply.

## Codex speed

When Codex advertises service tiers for the selected model, **Speed** shows those options separately from reasoning effort. **Standard** explicitly requests normal speed. **Default** clears the meeting override. Choosing a faster tier can consume more of your subscription allowance. Switching to another model resets the speed selection.

The optional **Use Fast by default for Assist** switch in the Codex provider settings is off initially. With it off, requests without a meeting override inherit Codex settings. With it on, Fast is preferred only for models that advertise it. You can still choose Standard for a single meeting.

NexQ sends an explicit tier only for the selected model in this meeting. If a refresh removes the tier or Codex does not confirm it at thread startup, the request stops. Refresh the list and choose an available option or reset the model.
