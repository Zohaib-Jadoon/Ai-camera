import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventsGateway } from '../events/events.gateway';
import { TrainingService } from './training.service';

describe('TrainingService Socket RPC orchestration', () => {
  let tmpRoot: string;
  let trainDir: string;
  let modelsDir: string;
  let streamTestBus: EventEmitter;
  let gateway: {
    isAiEngineConnected: jest.Mock;
    emitToAiEngines: jest.Mock;
    streamTestBus: EventEmitter;
  };
  let service: TrainingService;

  beforeEach(async () => {
    tmpRoot = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'madad-training-test-'),
    );
    trainDir = path.join(tmpRoot, 'training_data');
    modelsDir = path.join(tmpRoot, 'models');
    streamTestBus = new EventEmitter();
    gateway = {
      isAiEngineConnected: jest.fn().mockReturnValue(true),
      emitToAiEngines: jest.fn(),
      streamTestBus,
    };
    service = new TrainingService(
      gateway as unknown as EventsGateway,
      new ConfigService({
        TRAINING_DATA_DIR: trainDir,
        MODELS_DIR: modelsDir,
      }),
    );
    service.onModuleInit();
  });

  afterEach(async () => {
    service.onModuleDestroy();
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  });

  it('never uses child_process.spawn in training.service.ts', async () => {
    const source = await fs.promises.readFile(
      path.join(__dirname, 'training.service.ts'),
      'utf-8',
    );
    expect(source).not.toContain('child_process');
    expect(source).not.toContain('spawn(');
  });

  it('rejects invalid sop_name and disconnected AI Engine cleanly', async () => {
    await expect(
      service.startTraining(
        { originalname: 'ds.zip', buffer: Buffer.from('zip') },
        { sop_name: '../escape' },
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(service.getStatus('Bad Name!')).rejects.toThrow(
      BadRequestException,
    );

    gateway.isAiEngineConnected.mockReturnValue(false);
    await expect(
      service.startTraining(
        { originalname: 'ds.zip', buffer: Buffer.from('zip') },
        { sop_name: 'hardhat_sop' },
      ),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('saves dataset ZIP under TRAINING_DATA_DIR, emits start_training RPC, and tracks live socket state', async () => {
    const initial = await service.startTraining(
      { originalname: 'hardhat.zip', buffer: Buffer.from('PK\x03\x04test') },
      {
        sop_name: 'hardhat_sop',
        epochs: 20,
        batch_size: 8,
        base_model: 'yolov8n.pt',
        generalize_weapon: false,
        sop_title: 'Hardhat',
        alert_severity: 'HIGH',
        target_class: 'hardhat',
      },
    );

    expect(initial.status).toBe('QUEUED');
    expect(gateway.emitToAiEngines).toHaveBeenCalledWith(
      'start_training',
      expect.objectContaining({
        sop_name: 'hardhat_sop',
        epochs: 20,
        batch_size: 8,
        base_model: 'yolov8n.pt',
        generalize_weapon: false,
        sop_title: 'Hardhat',
        alert_severity: 'HIGH',
        target_class: 'hardhat',
      }),
    );
    const emittedCall = gateway.emitToAiEngines.mock.calls[0] as [
      string,
      { zip_path: string; zip_filename: string },
    ];
    expect(emittedCall[1].zip_path).toContain(path.join(trainDir, 'uploads'));
    expect(emittedCall[1].zip_filename).toMatch(/^hardhat_sop-\d+\.zip$/);

    streamTestBus.emit('training_progress', {
      sop_name: 'hardhat_sop',
      status: 'TRAINING',
      epoch: 5,
      total_epochs: 20,
      progress_pct: 25,
      box_loss: 0.4,
      cls_loss: 0.2,
      map50: 0.81,
      message: 'Epoch 5/20',
    });

    const status = await service.getStatus('hardhat_sop');
    expect(status.status).toBe('TRAINING');
    expect(status.epoch).toBe(5);
    expect(status.map50).toBe(0.81);

    streamTestBus.emit('sync_registry', {
      hardhat_sop: {
        sop_name: 'hardhat_sop',
        model_path: '/models/hardhat_sop.pt',
        map50: 0.9,
      },
    });

    const models = await service.listModels();
    expect(models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sop_name: 'hardhat_sop', map50: 0.9 }),
      ]),
    );
  });
});
