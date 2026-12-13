// backend/controllers/userController.js
const User = require('../models/User');
const ActivityLog = require('../models/ActivityLog');
const Task = require('../models/Task');
const PushSubscription = require('../models/PushSubscription');
const { getIO, isUserOnline } = require('../socket');
const { logAppEvent } = require('../utils/serviceLogger');

// @desc    Get all users / staff members enriched with lastActive & session stats
// @route   GET /api/users
// @access  Private/Admin
const getUsers = async (req, res) => {
  try {
    const [users, logActivityAgg, taskActivityAgg] = await Promise.all([
      User.find({}).select('-password').sort({ createdAt: -1 }).lean(),
      ActivityLog.aggregate([
        { $match: { loggedBy: { $ne: null } } },
        {
          $group: {
            _id: '$loggedBy',
            lastLogAt: { $max: { $ifNull: ['$timestamp', '$createdAt'] } },
            sessionsLogged: { $sum: 1 },
          },
        },
      ]),
      Task.aggregate([
        { $match: { completedBy: { $ne: null } } },
        {
          $group: {
            _id: '$completedBy',
            lastTaskAt: { $max: '$completedAt' },
            tasksCompleted: { $sum: 1 },
          },
        },
      ]),
    ]);

    const logMap = new Map();
    logActivityAgg.forEach((item) => {
      if (item._id) {
        logMap.set(String(item._id), {
          lastLogAt: item.lastLogAt,
          sessionsLogged: item.sessionsLogged || 0,
        });
      }
    });

    const taskMap = new Map();
    taskActivityAgg.forEach((item) => {
      if (item._id) {
        taskMap.set(String(item._id), {
          lastTaskAt: item.lastTaskAt,
          tasksCompleted: item.tasksCompleted || 0,
        });
      }
    });

    const TWO_MONTHS_MS = 60 * 24 * 60 * 60 * 1000;
    const nowMs = Date.now();

    const enrichedUsers = users.map((u) => {
      const idStr = String(u._id);
      const logInfo = logMap.get(idStr);
      const taskInfo = taskMap.get(idStr);
      const isElevated = ['admin', 'owner'].includes(String(u.role || '').toLowerCase());

      const candidateDates = [
        u.lastActive,
        u.lastLogin,
        logInfo?.lastLogAt,
        taskInfo?.lastTaskAt,
      ]
        .filter(Boolean)
        .map((d) => new Date(d).getTime())
        .filter((ms) => !isNaN(ms));

      const mostRecentMs =
        candidateDates.length > 0 ? Math.max(...candidateDates) : null;

      const createdMs = u.createdAt ? new Date(u.createdAt).getTime() : nowMs;
      const referenceActivityMs = mostRecentMs || createdMs;
      const isInactiveTwoMonths =
        !isElevated &&
        !isNaN(referenceActivityMs) &&
        nowMs - referenceActivityMs >= TWO_MONTHS_MS;

      const liveSocketOnline = !isElevated && isUserOnline(idStr);

      return {
        ...u,
        isArchived: Boolean(u.isArchived),
        archivedAt: u.archivedAt || null,
        isInactiveTwoMonths,
        isOnline: liveSocketOnline,
        lastActive: isElevated ? null : u.lastActive,
        lastLogin: isElevated ? null : u.lastLogin,
        lastActiveAt:
          !isElevated
            ? liveSocketOnline
              ? new Date().toISOString()
              : mostRecentMs
                ? new Date(mostRecentMs).toISOString()
                : null
            : null,
        sessionsLogged: logInfo?.sessionsLogged || 0,
        tasksCompleted: taskInfo?.tasksCompleted || 0,
      };
    });

    res.status(200).json(enrichedUsers);
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to fetch users' });
  }
};

// @desc    Get single user details
// @route   GET /api/users/:id
// @access  Private/Admin
const getUserById = async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('-password');
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    res.status(200).json(user);
  } catch (error) {
    res.status(500).json({ message: error.message || 'Error fetching user' });
  }
};

// @desc    Create a new staff member / operator
// @route   POST /api/users
// @access  Private/Admin
const createUser = async (req, res) => {
  try {
    const { name, email, username, password, role, userId } = req.body;

    if (!name || !username || !password) {
      return res.status(400).json({ message: 'Name, username, and password are required' });
    }

    const userExists = await User.findOne({
      $or: [
        { username: username.toLowerCase() },
        ...(email ? [{ email: email.toLowerCase() }] : [])
      ],
    });

    if (userExists) {
      return res.status(400).json({ message: 'Username or email already in use' });
    }

    const generatedUserId = userId || `usr_${username.toLowerCase().replace(/[^a-z0-9]/g, '')}_${Math.floor(1000 + Math.random() * 9000)}`;

    const user = await User.create({
      userId: generatedUserId,
      name,
      email: email ? email.toLowerCase() : undefined,
      username: username.toLowerCase(),
      password,
      role: role || 'operator',
      isActive: true,
    });

    logAppEvent({
      req,
      action: 'USER_CREATED',
      category: 'users',
      severity: 'success',
      title: `Created team account @${user.username} (${user.name})`,
      details: `Role: ${user.role} · Email: ${user.email || 'None'}`,
      targetId: user.userId || String(user._id),
      targetModel: 'User',
      metadata: {
        userId: user.userId,
        username: user.username,
        name: user.name,
        role: user.role,
      },
    });

    res.status(201).json({
      _id: user._id,
      userId: user.userId,
      name: user.name,
      username: user.username,
      email: user.email,
      role: user.role,
      isActive: user.isActive,
    });
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to create user' });
  }
};

// @desc    Update user details (Role, Name, Email)
// @route   PUT /api/users/:id
// @access  Private/Admin
const updateUser = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const beforeUser = {
      name: user.name,
      email: user.email,
      role: user.role,
      isActive: user.isActive,
    };

    user.name = req.body.name || user.name;
    user.email = req.body.email ? req.body.email.toLowerCase() : user.email;
    user.role = req.body.role || user.role;

    let wasActive = user.isActive;
    if (typeof req.body.isActive === 'boolean') {
      user.isActive = req.body.isActive;
    }

    const passwordChanged = Boolean(req.body.password && req.body.password.trim() !== '');
    if (passwordChanged) {
      user.password = req.body.password;
    }

    const updatedUser = await user.save();

    logAppEvent({
      req,
      action: 'USER_UPDATED',
      category: 'users',
      severity: 'info',
      title: `Updated member @${updatedUser.username || updatedUser.name}`,
      details: `Role: ${beforeUser.role} → ${updatedUser.role} · Active: ${beforeUser.isActive} → ${updatedUser.isActive}${passwordChanged ? ' · Password reset' : ''}`,
      targetId: String(updatedUser._id),
      targetModel: 'User',
      metadata: {
        before: beforeUser,
        after: {
          name: updatedUser.name,
          email: updatedUser.email,
          role: updatedUser.role,
          isActive: updatedUser.isActive,
          passwordChanged,
        },
      },
    });

    if (wasActive && !updatedUser.isActive) {
      await PushSubscription.deleteMany({ user: updatedUser._id }).catch(() => {});
      try {
        getIO().to(`user_${updatedUser._id}`).emit('account_deactivated', {
          message: 'Your account has been deactivated by an administrator.',
        });
      } catch (err) {
        console.error('Socket emit error:', err);
      }
    }

    res.status(200).json({
      _id: updatedUser._id,
      name: updatedUser.name,
      username: updatedUser.username,
      email: updatedUser.email,
      role: updatedUser.role,
      isActive: updatedUser.isActive,
    });
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to update user' });
  }
};

// @desc    Toggle staff active/inactive status
// @route   PATCH /api/users/:id/status
// @access  Private/Admin
const toggleUserStatus = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (user._id.toString() === req.user?._id?.toString()) {
      return res.status(400).json({ message: 'You cannot deactivate your own logged-in account' });
    }

    if (['admin', 'owner'].includes(String(user.role || '').toLowerCase())) {
      return res.status(403).json({ message: 'Admin and owner accounts cannot have their status toggled' });
    }

    user.isActive = !user.isActive;
    await user.save();

    logAppEvent({
      req,
      action: user.isActive ? 'USER_ACCESS_GRANTED' : 'USER_ACCESS_REVOKED',
      category: 'users',
      severity: user.isActive ? 'success' : 'warning',
      title: `${user.isActive ? 'Granted' : 'Revoked'} workspace access for @${user.username || user.name}`,
      details: `Account status changed to ${user.isActive ? 'active' : 'inactive'}`,
      targetId: String(user._id),
      targetModel: 'User',
      metadata: {
        username: user.username,
        name: user.name,
        isActive: user.isActive,
      },
    });

    if (!user.isActive) {
      await PushSubscription.deleteMany({ user: user._id }).catch(() => {});
      try {
        getIO().to(`user_${user._id}`).emit('account_deactivated', {
          message: 'Your account status has been changed to inactive by an admin.',
        });
      } catch (err) {
        console.error('Socket emit error:', err);
      }
    }

    res.status(200).json({
      message: `User status changed to ${user.isActive ? 'active' : 'inactive'}`,
      isActive: user.isActive,
    });
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to toggle status' });
  }
};

// @desc    Toggle user archive state (Preserves ObjectId references in Logs & Tasks)
// @route   PATCH /api/users/:id/archive
// @access  Private/Admin
const toggleArchiveUser = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (user._id.toString() === req.user?._id?.toString()) {
      return res.status(400).json({ message: 'You cannot archive your own logged-in account' });
    }

    const nextArchived =
      typeof req.body?.isArchived === 'boolean'
        ? req.body.isArchived
        : !user.isArchived;

    user.isArchived = nextArchived;
    if (nextArchived) {
      user.archivedAt = new Date();
      user.isActive = false;
      user.status = 'inactive';
    } else {
      user.archivedAt = null;
      user.isActive = true;
      user.status = 'active';
    }

    await user.save();

    logAppEvent({
      req,
      action: nextArchived ? 'USER_ARCHIVED' : 'USER_RESTORED',
      category: 'users',
      severity: nextArchived ? 'warning' : 'success',
      title: `${nextArchived ? 'Archived' : 'Restored'} team member @${user.username || user.name} (${user.name})`,
      details: nextArchived
        ? 'Login revoked and moved to Archive while preserving historical ObjectId links'
        : 'Restored to active workspace directory',
      targetId: String(user._id),
      targetModel: 'User',
      metadata: {
        username: user.username,
        name: user.name,
        role: user.role,
        isArchived: user.isArchived,
      },
    });
    if (nextArchived) {
      await PushSubscription.deleteMany({ user: user._id }).catch(() => {});
      try {
        getIO().to(`user_${user._id}`).emit('account_deactivated', {
          message: 'Your account has been archived by an administrator.',
        });
      } catch (err) {
        console.error('Socket emit error:', err);
      }
    }

    res.status(200).json({
      message: nextArchived ? 'Member archived successfully' : 'Member restored to active directory',
      isArchived: user.isArchived,
      archivedAt: user.archivedAt,
      isActive: user.isActive,
    });
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to update archive status' });
  }
};

// @desc    Delete user (Soft-archives if user has any linked logs or tasks)
// @route   DELETE /api/users/:id
// @access  Private/Admin
const deleteUser = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (user._id.toString() === req.user?._id?.toString()) {
      return res.status(400).json({ message: 'You cannot delete your own logged-in account' });
    }

    const [logCount, taskCount] = await Promise.all([
      ActivityLog.countDocuments({ loggedBy: user._id }),
      Task.countDocuments({
        $or: [
          { assignedTo: user._id },
          { completedBy: user._id },
          { createdBy: user._id },
        ],
      }),
    ]);

    if (logCount > 0 || taskCount > 0) {
      user.isArchived = true;
      user.archivedAt = new Date();
      user.isActive = false;
      user.status = 'inactive';
      await user.save();
      await PushSubscription.deleteMany({ user: user._id }).catch(() => {});

      try {
        getIO().to(`user_${user._id}`).emit('account_deactivated', {
          message: 'Your account has been archived by an administrator.',
        });
      } catch (err) {
        console.error('Socket emit error:', err);
      }

      return res.status(200).json({
        message: 'User has linked logs/tasks and was safely archived instead of deleted',
        archivedInstead: true,
        isArchived: true,
      });
    }

    try {
      getIO().to(`user_${user._id}`).emit('account_deactivated', {
        message: 'Your account has been deleted by an administrator.',
      });
    } catch (err) {
      console.error('Socket emit error:', err);
    }

    const deletedUserSnapshot = {
      _id: user._id,
      userId: user.userId,
      username: user.username,
      name: user.name,
      email: user.email,
      role: user.role,
    };

    await PushSubscription.deleteMany({ user: user._id }).catch(() => {});
    await user.deleteOne();

    logAppEvent({
      req,
      action: 'USER_DELETED',
      category: 'users',
      severity: 'danger',
      title: `Removed unlinked user account @${deletedUserSnapshot.username || deletedUserSnapshot.name}`,
      details: `Account had 0 linked logs/tasks and was permanently removed`,
      targetId: String(deletedUserSnapshot._id),
      targetModel: 'User',
      metadata: { deletedUser: deletedUserSnapshot },
    });

    res.status(200).json({ message: 'User deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to delete user' });
  }
};

// @desc    Update current logged-in user profile info & avatar photo
// @route   PUT /api/users/profile
// @access  Private
const updateUserProfile = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const previousUsername = user.username;
    const previousName = user.name;

    if (req.body.name) user.name = req.body.name.trim();
    if (req.body.phone) user.phone = req.body.phone.trim();

    if (req.body.username) {
      const sanitizedUsername = req.body.username.toLowerCase().replace(/\s+/g, '');
      
      if (sanitizedUsername !== user.username) {
        const usernameExists = await User.findOne({ username: sanitizedUsername });
        if (usernameExists) {
          return res.status(400).json({ message: 'Username is already taken by another user' });
        }
        user.username = sanitizedUsername;
      }
    }

    if (req.file && req.file.path) {
      user.photoUrl = req.file.path;
    }

    const updatedUser = await user.save();

    if (previousUsername !== updatedUser.username || previousName !== updatedUser.name) {
      logAppEvent({
        req,
        action: 'USER_PROFILE_CHANGED',
        category: 'users',
        severity: 'info',
        title: `Profile updated: @${previousUsername} → @${updatedUser.username} (${updatedUser.name})`,
        details: `ObjectId ${updatedUser._id} retained across all historical logs`,
        targetId: String(updatedUser._id),
        targetModel: 'User',
        metadata: {
          before: { username: previousUsername, name: previousName },
          after: { username: updatedUser.username, name: updatedUser.name },
        },
      });
    }

    res.json({
      _id: updatedUser._id,
      userId: updatedUser.userId,
      name: updatedUser.name,
      username: updatedUser.username,
      email: updatedUser.email,
      phone: updatedUser.phone,
      role: updatedUser.role,
      photoUrl: updatedUser.photoUrl,
    });
  } catch (error) {
    console.error('Update profile error:', error);
    res.status(500).json({ message: error.message || 'Server error updating profile' });
  }
};

module.exports = {
  getUsers,
  getUserById,
  createUser,
  updateUser,
  toggleUserStatus,
  toggleArchiveUser,
  deleteUser,
  updateUserProfile,
};
