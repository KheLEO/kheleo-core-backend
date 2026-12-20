import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayInit,
  OnGatewayConnection,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { ForbiddenException, Logger, Optional, UseGuards } from '@nestjs/common';
import { isUUID } from 'class-validator';

import {
  AuthenticatedSocket,
  AuthenticatedNamespace,
  WsAuthGuard,
} from '../../infrastructure/realtime/ws-auth.guard';

import { RoomAccessService } from '../../infrastructure/realtime/room-access.service';
import { RedisWsBridge } from '../../infrastructure/realtime/redis-ws-bridge.service';

export interface RosterMemberPayload {
  readonly user_id: string;
  readonly name: string;
  readonly assigned_role: string;
  readonly gti: number;
}

export interface RosterFormedEventData {
  readonly team_id: string;
  readonly team_name: string;
  readonly bracket_id: string;
  readonly roster: readonly RosterMemberPayload[];
}

@WebSocketGateway({
  namespace: '/ws/matchmaking',
  cors: { origin: '*' },
})
@UseGuards(WsAuthGuard)
export class MatchmakingGateway implements OnGatewayInit, OnGatewayConnection {
  @WebSocketServer()
  server!: AuthenticatedNamespace;

  private readonly logger = new Logger(MatchmakingGateway.name);

  constructor(
    private readonly auth: WsAuthGuard,
    private readonly access: RoomAccessService,
    @Optional() private readonly wsBridge?: RedisWsBridge,
  ) {}
  afterInit(server: AuthenticatedNamespace): void {
    this.auth.configure(server);
    this.wsBridge?.registerNamespace('/ws/matchmaking', server as never);
  }
  async handleConnection(client: AuthenticatedSocket): Promise<void> {
    await this.auth.accept(client);
  }

  @SubscribeMessage('join:user')
  async handleJoinUser(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { userId?: string } | null | undefined,
  ): Promise<void> {
    const userId = data?.userId;
    if (typeof userId !== 'string' || !isUUID(userId) || client.data.user?.sub !== userId) {
      throw new ForbiddenException("Cannot subscribe to another user's room.");
    }
    await this.joinRoom(client, `user:${userId}`);
  }

  @SubscribeMessage('join:bracket')
  async handleJoinBracket(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { bracketId: string },
  ): Promise<void> {
    if (!(await this.access.canJoin(client.data.user, 'bracket', data?.bracketId)))
      throw new ForbiddenException('Cannot subscribe to this bracket.');
    await this.joinRoom(client, `bracket:${data.bracketId}`);
  }

  private async joinRoom(client: AuthenticatedSocket, room: string): Promise<void> {
    try {
      await client.join(room);
    } catch (error) {
      this.logger.error(`Socket ${client.id} failed to join room ${room}`, error);
      throw error;
    }
    this.logger.debug(`Socket ${client.id} joined room ${room}`);
  }

  /**
   * Broadcasts the ROSTER_FORMED event targeting all matched members and the bracket room.
   */
  async emitRosterFormed(data: RosterFormedEventData, eventId?: string): Promise<boolean> {
    const payload = {
      event: 'ROSTER_FORMED',
      eventId,
      data,
    };

    const rooms = [
      `bracket:${data.bracket_id}`,
      ...data.roster.map((member) => `user:${member.user_id}`),
    ];
    if (this.server) {
      this.server
        .to(`bracket:${data.bracket_id}`)
        .to(data.roster.map((member) => `user:${member.user_id}`))
        .emit('ROSTER_FORMED', payload);
    } else if (this.wsBridge) {
      return this.wsBridge.publishEmit('/ws/matchmaking', rooms, 'ROSTER_FORMED', payload);
    } else throw new Error('Roster WebSocket delivery is unavailable');

    this.logger.log(
      `Dispatched ROSTER_FORMED for team ${data.team_name} (Bracket: ${data.bracket_id}, ${data.roster.length} members)`,
    );
    return true;
  }
}
