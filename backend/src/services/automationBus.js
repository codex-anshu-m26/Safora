import { EventEmitter } from 'node:events';

class AutomationEventBus extends EventEmitter {
  emitUserEvent(userId, eventType, payload) {
    this.emit(`user:${userId}`, {
      type: eventType,
      timestamp: new Date().toISOString(),
      payload,
    });
  }

  subscribeUser(userId, listener) {
    const channel = `user:${userId}`;
    this.on(channel, listener);
    return () => this.off(channel, listener);
  }
}

export const automationBus = new AutomationEventBus();
