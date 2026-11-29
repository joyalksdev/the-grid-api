// controllers/taskController.js
const Task = require('../models/Task');
const { getIO } = require('../socket');
const {
  ensureDailyTaskRollover,
  getCurrentDayOfWeekIST,
} = require('../jobs/taskScheduler');
const { logAppEvent } = require('../utils/serviceLogger');

/**
 * @desc    Get all tasks with optional status, taskType, & priority filtering
 * @route   GET /api/tasks
 */
const getTasks = async (req, res, next) => {
  try {
    // Lazily ensure daily/weekly tasks completed before today's IST midnight (or >24h ago) are rolled over
    await ensureDailyTaskRollover().catch(() => {});

    const { status, taskType, priority, activeTodayOnly } = req.query;
    const query = {};

    if (status && status !== 'all') query.status = status;
    if (taskType && taskType !== 'all') query.taskType = taskType;
    if (priority && priority !== 'all') query.priority = priority;

    const todayDayIST = getCurrentDayOfWeekIST();

    const tasks = await Task.find(query)
      .populate('assignedTo', 'name username email photoUrl role status isActive')
      .populate('createdBy', 'name username role')
      .populate('completedBy', 'name username role')
      .sort({ orderIndex: 1, createdAt: -1 })
      .lean();

    const enrichedTasks = tasks.map((t) => {
      const normalizedDay =
        t.taskType === 'weekly'
          ? typeof t.recurringDay === 'number'
            ? t.recurringDay
            : 1
          : null;
      const isDueToday =
        t.taskType !== 'weekly' || normalizedDay === todayDayIST;

      return {
        ...t,
        recurringDay: normalizedDay,
        isDueToday,
        todayDayIST,
      };
    });

    if (activeTodayOnly === 'true') {
      return res.json(enrichedTasks.filter((t) => t.isDueToday));
    }

    res.json(enrichedTasks);
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Create a new task & broadcast via Socket
 * @route   POST /api/tasks
 */
const createTask = async (req, res, next) => {
  try {
    const {
      title,
      description,
      taskType,
      recurringDay,
      priority,
      assignedTo,
      scheduledFor,
      notes,
    } = req.body;

    const resolvedType = taskType || 'daily';
    const resolvedRecurringDay =
      resolvedType === 'weekly'
        ? typeof recurringDay === 'number' && recurringDay >= 0 && recurringDay <= 6
          ? recurringDay
          : Number.isInteger(Number(recurringDay)) &&
              Number(recurringDay) >= 0 &&
              Number(recurringDay) <= 6
            ? Number(recurringDay)
            : 1
        : null;

    const newTask = await Task.create({
      title,
      description,
      taskType: resolvedType,
      recurringDay: resolvedRecurringDay,
      priority: priority || 'medium',
      assignedTo: assignedTo || null,
      createdBy: req.user._id,
      scheduledFor: scheduledFor ? new Date(scheduledFor) : null,
      notes,
    });

    const populatedTask = await Task.findById(newTask._id)
      .populate('assignedTo', 'name username email photoUrl role status isActive')
      .populate('createdBy', 'name username role')
      .lean();

    const todayDayIST = getCurrentDayOfWeekIST();
    const payload = {
      ...populatedTask,
      isDueToday:
        populatedTask.taskType !== 'weekly' ||
        populatedTask.recurringDay === todayDayIST,
      todayDayIST,
    };

    getIO().emit('task_created', payload);

    logAppEvent({
      req,
      action: 'TASK_CREATED',
      category: 'tasks',
      severity: 'success',
      title: `Created ${resolvedType} task: "${newTask.title}"`,
      details: `Priority: ${newTask.priority}${resolvedType === 'weekly' ? ` · Day: ${resolvedRecurringDay}` : ''}`,
      targetId: String(newTask._id),
      targetModel: 'Task',
      metadata: {
        title: newTask.title,
        taskType: resolvedType,
        recurringDay: resolvedRecurringDay,
        priority: newTask.priority,
      },
    });

    res.status(201).json(payload);
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Update task status & broadcast via Socket
 * @route   PATCH /api/tasks/:id/status
 */
const updateTaskStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status, notes } = req.body;

    const updateData = { status };
    if (notes !== undefined) updateData.notes = notes;

    if (status === 'completed' || status === 'verified') {
      updateData.completedBy = req.user._id;
      updateData.completedAt = new Date();
      updateData.isOverdue = false;
    } else if (status === 'pending' || status === 'in_progress') {
      updateData.completedBy = null;
      updateData.completedAt = null;
    }

    const updatedTask = await Task.findByIdAndUpdate(id, updateData, {
      new: true,
      runValidators: true,
    })
      .populate('assignedTo', 'name username email photoUrl role status isActive')
      .populate('createdBy', 'name username role')
      .populate('completedBy', 'name username role')
      .lean();

    if (!updatedTask) {
      return res.status(404).json({ error: 'Task not found' });
    }

    getIO().emit('task_status_changed', updatedTask);

    logAppEvent({
      req,
      action: status === 'completed' || status === 'verified' ? 'TASK_COMPLETED' : 'TASK_REOPENED',
      category: 'tasks',
      severity: status === 'completed' || status === 'verified' ? 'success' : 'info',
      title: `${status === 'completed' || status === 'verified' ? 'Completed' : 'Reopened'} task: "${updatedTask.title}"`,
      details: `Type: ${updatedTask.taskType} · Priority: ${updatedTask.priority}`,
      targetId: String(updatedTask._id),
      targetModel: 'Task',
      metadata: {
        title: updatedTask.title,
        status: updatedTask.status,
        taskType: updatedTask.taskType,
      },
    });

    res.json(updatedTask);
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Update full task details & broadcast
 * @route   PUT /api/tasks/:id
 */
const updateTask = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      title,
      description,
      taskType,
      recurringDay,
      priority,
      assignedTo,
      scheduledFor,
      notes,
    } = req.body;

    const resolvedRecurringDay =
      taskType === 'weekly'
        ? typeof recurringDay === 'number' && recurringDay >= 0 && recurringDay <= 6
          ? recurringDay
          : Number.isInteger(Number(recurringDay)) &&
              Number(recurringDay) >= 0 &&
              Number(recurringDay) <= 6
            ? Number(recurringDay)
            : 1
        : null;

    const updatedTask = await Task.findByIdAndUpdate(
      id,
      {
        title,
        description,
        taskType,
        recurringDay: resolvedRecurringDay,
        priority,
        assignedTo: assignedTo || null,
        scheduledFor: scheduledFor ? new Date(scheduledFor) : null,
        notes,
      },
      { new: true, runValidators: true }
    )
      .populate('assignedTo', 'name username email photoUrl role status isActive')
      .populate('createdBy', 'name username role')
      .populate('completedBy', 'name username role')
      .lean();

    if (!updatedTask) {
      return res.status(404).json({ error: 'Task not found' });
    }

    const todayDayIST = getCurrentDayOfWeekIST();
    const payload = {
      ...updatedTask,
      isDueToday:
        updatedTask.taskType !== 'weekly' ||
        updatedTask.recurringDay === todayDayIST,
      todayDayIST,
    };

    getIO().emit('task_updated', payload);

    logAppEvent({
      req,
      action: 'TASK_UPDATED',
      category: 'tasks',
      severity: 'info',
      title: `Updated task: "${updatedTask.title}"`,
      details: `Type: ${updatedTask.taskType} · Priority: ${updatedTask.priority}`,
      targetId: String(updatedTask._id),
      targetModel: 'Task',
      metadata: {
        title: updatedTask.title,
        taskType: updatedTask.taskType,
        recurringDay: updatedTask.recurringDay,
        priority: updatedTask.priority,
      },
    });

    res.json(payload);
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Delete a task & broadcast
 * @route   DELETE /api/tasks/:id
 */
const deleteTask = async (req, res, next) => {
  try {
    const { id } = req.params;
    const deletedTask = await Task.findByIdAndDelete(id);

    if (!deletedTask) {
      return res.status(404).json({ error: 'Task not found' });
    }

    getIO().emit('task_deleted', { id });

    logAppEvent({
      req,
      action: 'TASK_DELETED',
      category: 'tasks',
      severity: 'danger',
      title: `Deleted ${deletedTask.taskType || 'daily'} task: "${deletedTask.title}"`,
      details: `Removed task (${deletedTask.priority} priority, status: ${deletedTask.status})`,
      targetId: String(deletedTask._id),
      targetModel: 'Task',
      metadata: {
        deletedTask: {
          _id: deletedTask._id,
          title: deletedTask.title,
          description: deletedTask.description,
          taskType: deletedTask.taskType,
          recurringDay: deletedTask.recurringDay,
          priority: deletedTask.priority,
          status: deletedTask.status,
        },
      },
    });

    res.json({ message: 'Task deleted successfully', id });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Manually reset all completed daily tasks back to pending
 * @route   POST /api/tasks/reset-daily
 */
const resetDailyTasks = async (req, res, next) => {
  try {
    const now = new Date();
    const result = await Task.updateMany(
      {
        $or: [
          { taskType: 'daily' },
          { taskType: 'weekly' },
          { taskType: { $exists: false } },
        ],
        status: { $in: ['completed', 'verified'] },
      },
      {
        $set: {
          status: 'pending',
          completedBy: null,
          completedAt: null,
          isOverdue: false,
          lastResetAt: now,
        },
      }
    );

    getIO().emit('tasks_rolled_over');

    logAppEvent({
      req,
      action: 'TASKS_DAILY_RESET',
      category: 'tasks',
      severity: 'warning',
      title: `Manually reset ${result.modifiedCount || 0} completed daily/weekly tasks to pending`,
      details: 'Triggered manual checklist reset from Task Board',
      targetModel: 'Task',
      metadata: { resetCount: result.modifiedCount || 0 },
    });

    res.json({
      message: 'Daily tasks reset to pending',
      resetCount: result.modifiedCount || 0,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getTasks,
  createTask,
  updateTaskStatus,
  updateTask,
  deleteTask,
  resetDailyTasks,
};
