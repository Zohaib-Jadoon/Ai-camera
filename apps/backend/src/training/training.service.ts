import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import { EventsGateway } from '../events/events.gateway';
import { SOP_NAME_REGEX } from './dto/start-training.dto';

export interface TrainingOptions {
  sop_name: string;
  sop_title?: string;
  sop_description?: string;
  alert_title?: string;
  alert_message?: string;
  alert_severity?: string;
  target_class?: string;
  generalize_weapon?: boolean | string;
  base_model?: string;
  epochs?: number | string;
  batch_size?: number | string;
}

export interface TrainingProgress {
  sop_name: string;
  status:
    | 'QUEUED'
    | 'EXTRACTING'
    | 'PREPARING'
    | 'TRAINING'
    | 'COMPLETED'
    | 'FAILED';
  epoch: number;
  total_epochs: number;
  progress_pct: number;
  box_loss: number;
  cls_loss: number;
  map50: number;
  message: string;
  error?: string | null;
  logs?: string[];
  updated_at?: number;
}

export interface UploadedDatasetFile {
  originalname?: string;
  buffer?: Buffer;
  path?: string;
}

export interface TrainedModelEntry {
  sop_name: string;
  model_path?: string;
  map50?: number | null;
  epochs?: number | null;
  size_mb?: number;
  registered_at?: string;
  notes?: string;
  [key: string]: unknown;
}

const SAFE_BASE_MODEL_REGEX = /^[a-zA-Z0-9._-]{1,64}\.pt$/;

@Injectable()
export class TrainingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TrainingService.name);
  private readonly trainingDataDir: string;
  private readonly uploadDir: string;
  private readonly modelsDir: string;

  private readonly progressBySop = new Map<string, TrainingProgress>();
  private registrySnapshot: Record<string, TrainedModelEntry> = {};
  private syncedModels: TrainedModelEntry[] = [];

  private readonly onTrainingProgress = (payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    const progress = payload as Partial<TrainingProgress>;
    if (
      typeof progress.sop_name !== 'string' ||
      !SOP_NAME_REGEX.test(progress.sop_name)
    ) {
      return;
    }
    const existing = this.progressBySop.get(progress.sop_name);
    this.progressBySop.set(progress.sop_name, {
      sop_name: progress.sop_name,
      status: progress.status ?? existing?.status ?? 'QUEUED',
      epoch: progress.epoch ?? existing?.epoch ?? 0,
      total_epochs: progress.total_epochs ?? existing?.total_epochs ?? 30,
      progress_pct: progress.progress_pct ?? existing?.progress_pct ?? 0,
      box_loss: progress.box_loss ?? existing?.box_loss ?? 0,
      cls_loss: progress.cls_loss ?? existing?.cls_loss ?? 0,
      map50: progress.map50 ?? existing?.map50 ?? 0,
      message: progress.message ?? existing?.message ?? '',
      error: progress.error ?? null,
      logs: progress.logs ?? existing?.logs,
      updated_at: progress.updated_at ?? Date.now(),
    });
  };

  private readonly onSyncRegistry = (payload: unknown) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return;
    }
    const next: Record<string, TrainedModelEntry> = {};
    for (const [key, entry] of Object.entries(
      payload as Record<string, unknown>,
    )) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        next[key] = entry as TrainedModelEntry;
      }
    }
    this.registrySnapshot = next;
  };

  private readonly onSyncModels = (payload: unknown) => {
    if (!Array.isArray(payload)) return;
    this.syncedModels = payload.filter((item): item is TrainedModelEntry =>
      Boolean(item && typeof item === 'object' && !Array.isArray(item)),
    );
  };

  constructor(
    private readonly eventsGateway: EventsGateway,
    @Optional() private readonly config?: ConfigService,
  ) {
    const defaultRoot = path.resolve(__dirname, '../../../ai-engine');
    this.trainingDataDir = path.resolve(
      config?.get<string>('TRAINING_DATA_DIR') ||
        path.join(defaultRoot, 'training_data'),
    );
    this.uploadDir = path.join(this.trainingDataDir, 'uploads');
    this.modelsDir = path.resolve(
      config?.get<string>('MODELS_DIR') || path.join(defaultRoot, 'models'),
    );

    fs.mkdirSync(this.uploadDir, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });
  }

  onModuleInit(): void {
    const bus = this.eventsGateway?.streamTestBus;
    if (!bus) return;
    bus.on('training_progress', this.onTrainingProgress);
    bus.on('sync_registry', this.onSyncRegistry);
    bus.on('sync_models', this.onSyncModels);
  }

  onModuleDestroy(): void {
    const bus = this.eventsGateway?.streamTestBus;
    if (!bus) return;
    bus.removeListener('training_progress', this.onTrainingProgress);
    bus.removeListener('sync_registry', this.onSyncRegistry);
    bus.removeListener('sync_models', this.onSyncModels);
  }

  private assertValidSopName(sopName: unknown): string {
    if (typeof sopName !== 'string' || !SOP_NAME_REGEX.test(sopName)) {
      throw new BadRequestException(
        'Invalid sop_name: must match ^[a-z0-9_-]{1,64}$',
      );
    }
    return sopName;
  }

  /**
   * Save uploaded dataset ZIP safely under TRAINING_DATA_DIR and delegate
   * training execution to the AI Engine over Socket.IO RPC (no Python spawn in backend).
   */
  async startTraining(
    file: UploadedDatasetFile,
    options: TrainingOptions,
  ): Promise<TrainingProgress> {
    if (!file) {
      throw new BadRequestException('No dataset ZIP file uploaded');
    }

    const sopName = this.assertValidSopName(options?.sop_name);

    const parsedEpochs = Number(options.epochs ?? 30);
    const epochs = Number.isFinite(parsedEpochs)
      ? Math.max(1, Math.min(Math.trunc(parsedEpochs), 500))
      : 30;
    const parsedBatch = Number(options.batch_size ?? 16);
    const batchSize = Number.isFinite(parsedBatch)
      ? Math.max(1, Math.min(Math.trunc(parsedBatch), 256))
      : 16;

    const baseModel = options.base_model || 'yolov8n.pt';
    if (!SAFE_BASE_MODEL_REGEX.test(baseModel)) {
      throw new BadRequestException('Invalid base_model filename');
    }

    const generalize =
      String(options.generalize_weapon ?? 'true').toLowerCase() !== 'false';

    if (!this.eventsGateway.isAiEngineConnected()) {
      throw new ServiceUnavailableException(
        'AI Engine is currently offline or not connected via socket.',
      );
    }

    const zipFilename = `${sopName}-${Date.now()}.zip`;
    const zipPath = path.resolve(this.uploadDir, zipFilename);
    if (!zipPath.startsWith(path.resolve(this.uploadDir) + path.sep)) {
      throw new BadRequestException('Invalid dataset upload path');
    }

    if (file.buffer) {
      await fs.promises.writeFile(zipPath, file.buffer);
    } else if (file.path) {
      await fs.promises.copyFile(file.path, zipPath);
      await fs.promises.unlink(file.path).catch(() => {});
    } else {
      throw new BadRequestException('Invalid file format received');
    }

    this.logger.log(
      `Dataset saved to ${zipPath}. Dispatching start_training RPC for SOP: ${sopName}`,
    );

    const initialProgress: TrainingProgress = {
      sop_name: sopName,
      status: 'QUEUED',
      epoch: 0,
      total_epochs: epochs,
      progress_pct: 0,
      box_loss: 0,
      cls_loss: 0,
      map50: 0,
      message: 'Training job queued on AI Engine.',
      updated_at: Date.now(),
    };
    this.progressBySop.set(sopName, initialProgress);

    this.eventsGateway.emitToAiEngines('start_training', {
      sop_name: sopName,
      zip_path: zipPath,
      zip_filename: zipFilename,
      epochs,
      batch_size: batchSize,
      base_model: baseModel,
      generalize_weapon: generalize,
      sop_title: options.sop_title,
      sop_description: options.sop_description,
      alert_title: options.alert_title,
      alert_message: options.alert_message,
      alert_severity: options.alert_severity,
      target_class: options.target_class,
    });

    return initialProgress;
  }

  /**
   * Return live progress tracked via Socket RPC (`training_progress`), falling
   * back to shared volume metadata when mounted.
   */
  async getStatus(sopName: string): Promise<TrainingProgress> {
    const cleanSop = this.assertValidSopName(sopName);
    const live = this.progressBySop.get(cleanSop);

    const sopFolder = path.resolve(this.trainingDataDir, cleanSop);
    if (!sopFolder.startsWith(this.trainingDataDir + path.sep)) {
      throw new BadRequestException('Invalid SOP directory');
    }
    const progressFile = path.join(sopFolder, 'progress.json');
    const logFile = path.join(sopFolder, 'training.log');

    let progress: TrainingProgress = live
      ? { ...live }
      : {
          sop_name: cleanSop,
          status: 'QUEUED',
          epoch: 0,
          total_epochs: 30,
          progress_pct: 0,
          box_loss: 0,
          cls_loss: 0,
          map50: 0,
          message: 'Waiting for training to start...',
        };

    if (!live && fs.existsSync(progressFile)) {
      try {
        const raw = await fs.promises.readFile(progressFile, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<TrainingProgress>;
        progress = { ...progress, ...parsed };
      } catch {
        this.logger.warn(`Could not parse progress.json for ${cleanSop}`);
      }
    }

    if (!progress.logs && fs.existsSync(logFile)) {
      try {
        const logContent = await fs.promises.readFile(logFile, 'utf-8');
        const lines = logContent.split(/\r?\n/).filter(Boolean);
        progress.logs = lines.slice(-60);
      } catch {
        progress.logs = [];
      }
    }

    return progress;
  }

  /**
   * List registered models using synced registry state and/or shared models volume.
   */
  async listModels(): Promise<TrainedModelEntry[]> {
    if (
      Object.keys(this.registrySnapshot).length === 0 &&
      this.eventsGateway.isAiEngineConnected()
    ) {
      this.eventsGateway.emitToAiEngines('request_registry', {});
    }

    const modelsMap = new Map<string, TrainedModelEntry>();

    for (const entry of Object.values(this.registrySnapshot)) {
      if (entry?.sop_name) {
        modelsMap.set(entry.sop_name, entry);
      }
    }
    for (const entry of this.syncedModels) {
      if (entry?.sop_name && !modelsMap.has(entry.sop_name)) {
        modelsMap.set(entry.sop_name, entry);
      }
    }

    const registryPath = path.join(this.modelsDir, 'registry.json');
    if (fs.existsSync(registryPath)) {
      try {
        const raw = await fs.promises.readFile(registryPath, 'utf-8');
        const diskRegistry = JSON.parse(raw) as Record<
          string,
          TrainedModelEntry
        >;
        for (const entry of Object.values(diskRegistry)) {
          if (entry?.sop_name && !modelsMap.has(entry.sop_name)) {
            modelsMap.set(entry.sop_name, entry);
          }
        }
      } catch (err) {
        this.logger.warn(
          `Failed to read registry.json: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const ptFiles = fs.existsSync(this.modelsDir)
      ? (await fs.promises.readdir(this.modelsDir)).filter((f) =>
          f.endsWith('.pt'),
        )
      : [];

    for (const pt of ptFiles) {
      const sop = pt.replace(/\.pt$/, '');
      if (!modelsMap.has(sop)) {
        const stat = await fs.promises.stat(path.join(this.modelsDir, pt));
        modelsMap.set(sop, {
          sop_name: sop,
          model_path: path.join(this.modelsDir, pt),
          map50: null,
          epochs: null,
          size_mb: Math.round((stat.size / (1024 * 1024)) * 10) / 10,
          registered_at: stat.mtime.toISOString(),
          notes: 'Pre-existing model weights',
        });
      }
    }

    return Array.from(modelsMap.values());
  }

  /**
   * Hot-swap camera AI detector to use the specified SOP's model.
   */
  deployModel(sopName: string): { ok: boolean; message: string } {
    const cleanSop = this.assertValidSopName(sopName);
    this.logger.log(`Triggering hot-deploy for model SOP: ${cleanSop}`);

    if (!this.eventsGateway.isAiEngineConnected()) {
      throw new ServiceUnavailableException(
        'AI Engine is currently offline or not connected via socket.',
      );
    }

    this.eventsGateway.emitToAiEngines('request_model_swap', {
      sop_name: cleanSop,
    });
    return {
      ok: true,
      message: `Hot-swap request sent to AI Engine for SOP: ${cleanSop}`,
    };
  }
}
