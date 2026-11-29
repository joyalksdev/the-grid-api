const express = require('express');
const router = express.Router();
const upload = require('../middleware/upload');
const { protect, authorizeRoles } = require('../middleware/authMiddleware');
const {
  getUsers,
  getUserById,
  createUser,
  updateUser,
  toggleUserStatus,
  toggleArchiveUser,
  deleteUser,
  updateUserProfile,
} = require('../controllers/userController');
const { inviteUser } = require('../controllers/authController');

// ---------------------------------------------------------------------------
// 1. ALL ROUTES REQUIRE AUTHENTICATION
// ---------------------------------------------------------------------------
router.use(protect);

// ---------------------------------------------------------------------------
// 2. SELF-SERVICE / OPERATOR ROUTES (ANY AUTHENTICATED USER)
// ---------------------------------------------------------------------------
// @route   PUT /api/users/profile
// @desc    Update logged-in user's own profile info & avatar photo
// @access  Private (Admin & Operators)
router.put('/profile', upload.single('avatar'), updateUserProfile);

// ---------------------------------------------------------------------------
// 3. ADMIN / OWNER MANAGEMENT ROUTES
// ---------------------------------------------------------------------------
router.use(authorizeRoles('admin', 'owner'));

// @route   GET /api/users
// @desc    Get all users list
// @route   POST /api/users
// @desc    Create a new user/staff member
router.route('/')
  .get(getUsers)
  .post(createUser);

// @route   GET /api/users/:id
// @route   PUT /api/users/:id
// @route   DELETE /api/users/:id
router.route('/:id')
  .get(getUserById)
  .put(updateUser)
  .delete(deleteUser);

// @route   PATCH /api/users/:id/status
// @desc    Toggle user status (Active / Inactive)
router.patch('/:id/status', toggleUserStatus);

// @route   PATCH /api/users/:id/archive
// @desc    Toggle user archive state (Preserves ObjectId references)
router.patch('/:id/archive', toggleArchiveUser);

// Admin Invite Trigger
router.post('/invite', inviteUser);

module.exports = router;
